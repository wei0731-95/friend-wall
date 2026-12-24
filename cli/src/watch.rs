//! 背景程式：每個工作目錄一個，掃描修改、抓主線、併回主線、自動更新。
use crate::connect;
use crate::git::{Repo, fetch_main, find_repo, has_commit};
use crate::hook::{outbox, take_outbox};
use crate::merge::{Lock, merge_and_report, merging};
use crate::proc::{alive, detach};
use crate::setup::tend;
use crate::state::{Config, Res, Space, home, log, read_config, space};
use crate::sync::{Answer, Extra, sync};
use crate::undo::{self, undo_and_report};
use crate::update::{take_main, write_records};
use std::path::Path;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

/// 幾秒一輪
static EVERY: LazyLock<f64> = LazyLock::new(|| std::env::var("WALL_WATCH_SECONDS").ok().and_then(|s| s.parse().ok()).filter(|n| *n > 0.0).unwrap_or(30.0));
const HOUR: f64 = 3600.0;

/// 背景程式正在跑就回傳它的 pid。
pub fn watch_pid(root: &Path) -> Option<u32> {
    let state = space(root);
    let lock: Lock = state.read("watch")?;
    (state.age("watch.json") < *EVERY * 3.0 + 60.0 && alive(lock.pid)).then_some(lock.pid)
}

/// 確保這個工作目錄有一個背景程式在顧。
pub fn ensure_watch(root: &Path) {
    if std::env::var("WALL_NO_WATCH").is_ok_and(|v| !v.is_empty()) || watch_pid(root).is_some() {
        return;
    }
    if let Err(err) = detach(&connect::program(), &["watch", &root.to_string_lossy()], &home()) {
        log(&format!("背景程式沒有啟動：{err}"));
    }
}

/// 讓背景程式馬上跑一輪，不用等 30 秒。
pub fn wake(root: &Path) {
    space(root).touch("wake");
}

/// 使用者自己在終端機留的話，沒有 hook 會幫忙送，由背景程式馬上處理。
pub fn hurry(root: &Path) {
    space(root).touch("hurry");
    ensure_watch(root);
    wake(root);
}

/// 有空的時候做：寫決定、併回主線、拿新版。
fn chores(repo: &Repo, config: &Config, answer: &Answer) -> Res<()> {
    let state = space(&repo.root);
    if !answer.records.is_empty() {
        let ids: Vec<i64> = answer.records.iter().map(|r| r.id).collect();
        let done = write_records(repo, config, &answer.records);
        sync(repo, config, Extra::watch(10_000).with(if done { "recorded" } else { "unrecorded" }, ids))?;
    }
    if let Some(undo) = &answer.undo {
        undo_and_report(repo, config, undo); // 不碰這個資料夾，所以 AI 正在做也沒關係
    }
    if answer.working || merging(&repo.root) {
        return Ok(());
    }
    if answer.merge {
        merge_and_report(&repo.root, &|_| {});
        return Ok(());
    }
    if let Some(place) = take_main(repo, config)
        && state.text("place").as_deref() != Some(place)
        && let Some(now) = find_repo(&repo.root)
    {
        sync(&now, config, Extra::watch(10_000).with("place", place).scan())?;
        state.write("place", place);
    }
    Ok(())
}

fn round(root: &Path, repo: &mut Repo, config: &Config, state: &Space) -> Res<Option<Answer>> {
    // 有人看過更新的主線，就不等下一次，馬上抓。
    let newer = state.text("main");
    let unseen = newer.as_ref().is_some_and(|sha| Some(sha) != state.text("fetched-for").as_ref() && !has_commit(root, sha));
    if state.age("fetched") >= *EVERY * 1.8 || unseen {
        state.write("fetched-for", &newer);
        state.touch("fetched");
        fetch_main(root, config.base.as_deref(), 20);
    }
    let mut extra = Extra::watch(10_000).scan();
    // 通常由緊接著的 hook 送出；hook 沒跑到（例如 Codex 還沒信任），十秒後由這裡補送。
    if std::fs::metadata(outbox(root)).and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|d| d.as_secs() >= 10)) || state.age("hurry") < 60.0 {
        take_outbox(repo, config, &mut extra, &mut vec![]);
    }
    let answer = sync(repo, config, extra)?;
    if let (Some(a), Some(now)) = (&answer, find_repo(root)) {
        if a.main.is_some() {
            state.write("main", &a.main);
        }
        chores(&now, config, a)?;
    }
    Ok(answer)
}

/// AI 沒在用、手上也沒有等著併回或等著別人的事，一小時後自己結束；最久 24 小時。
pub fn watch(root: &Path) {
    let state = space(root);
    if watch_pid(root).is_some() {
        return;
    }
    let me = std::process::id();
    let mine = || space(root).read::<Lock>("watch").is_some_and(|l| l.pid == me);
    state.write("watch", &Lock { pid: me });
    connect::sweep();
    undo::sweep();
    if let Some(repo) = find_repo(root) {
        tend(&repo);
    }
    // 檢查可能要跑好幾分鐘，這段時間也要讓別人知道背景程式還活著。
    let place = root.to_path_buf();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_secs_f64(*EVERY));
            let state = space(&place);
            if state.read::<Lock>("watch").is_some_and(|l| l.pid == me) {
                state.write("watch", &Lock { pid: me });
            }
        }
    });
    loop {
        let Some(mut repo) = find_repo(root) else { break };
        let Some(config) = read_config(&repo.root) else { break };
        if !mine() {
            return; // 被另一個取代，或使用者要求停止
        }
        state.write("watch", &Lock { pid: me });
        let started = Instant::now();
        let mut busy = true;
        match round(root, &mut repo, &config, &state) {
            Ok(Some(answer)) => {
                busy = answer.busy;
                if connect::outdated(&answer) && !answer.working && connect::upgrade(&config.server) {
                    state.remove("watch");
                    return ensure_watch(root); // 換新版接手
                }
            }
            Ok(None) => {}
            Err(err) => {
                log(&format!("watch: {err}"));
                if [401, 409].contains(&err.status) {
                    break;
                }
            }
        }
        let idle = state.age("active");
        if idle > 24.0 * HOUR || idle > HOUR && !busy {
            break;
        }
        while started.elapsed().as_secs_f64() < *EVERY && state.age("wake") > started.elapsed().as_secs_f64() {
            std::thread::sleep(Duration::from_secs_f64(EVERY.min(0.5)));
        }
    }
    if mine() {
        state.remove("watch");
    }
}
