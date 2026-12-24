//! 還原已經併回主線的任務，或把還原過的加回來。在另外一個暫時的資料夾裡做，使用者手上的檔案完全不動。
use crate::checks::{Check, find_checks, package_manager, run_command};
use crate::git::{Opts, Repo, dirty, fetch_main, git, has_commit, is_ancestor, main_ref, try_git};
use crate::merge::{Outcome, Say, fail, lock_file, plain};
use crate::proc::alive;
use crate::state::{Config, Res, home, log, random_hex};
use crate::sync::{Extra, sync};
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};

pub const UNDO_LOG: &str = ".wall/local/undo.log";

/// 把主線從 from 變成 to 的那些修改，疊到現在的主線上。還原就是反過來的方向。
#[derive(Deserialize)]
pub struct Step {
    pub from: String,
    pub to: String,
}
#[derive(Deserialize)]
pub struct Undo {
    pub id: i64,
    pub title: String,
    /// true 是把還原過的加回來
    pub back: bool,
    pub steps: Vec<Step>,
}

/// 暫時的資料夾，用完就刪。名稱帶著 pid，當機留下的下次會清掉。
struct Place<'a> {
    root: &'a Path,
    dir: PathBuf,
}
fn places() -> PathBuf {
    home().join("undo")
}
impl<'a> Place<'a> {
    fn new(root: &'a Path, sha: &str) -> Option<Self> {
        let place = Place { root, dir: places().join(format!("{}-{}", std::process::id(), random_hex(3))) };
        let _ = fs::create_dir_all(places());
        let made = try_git(root, &["worktree", "add", "--quiet", "--detach", &place.dir.to_string_lossy(), sha], Opts { secs: 120, ..Default::default() });
        if !made.ok {
            log(&format!("還原：開不了暫時的資料夾：{}", made.err));
            return None;
        }
        Some(place)
    }
}
impl Drop for Place<'_> {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
        git(self.root, &["worktree", "prune"]);
    }
}
/// 清掉當機時留下來的暫時資料夾
pub fn sweep() {
    for entry in fs::read_dir(places()).into_iter().flatten().flatten() {
        let pid = entry.file_name().to_string_lossy().split('-').next().and_then(|p| p.parse().ok());
        if !pid.is_some_and(alive) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn stopped(note: impl Into<String>) -> Res<Outcome> {
    Ok(fail(note))
}

fn work(repo: &Repo, config: &Config, undo: &Undo, say: Say) -> Res<Outcome> {
    let root = repo.root.as_path();
    let base = config.base.as_deref();
    let word = if undo.back { "加回來" } else { "還原" };
    let _ = fs::remove_file(root.join(UNDO_LOG));
    say("抓最新的主線");
    if !fetch_main(root, base, 60) {
        return stopped("連不上 GitHub，或沒有權限");
    }
    for _ in 0..3 {
        let Some(main) = main_ref(root, base).filter(|m| m.remote()) else { return stopped("找不到 GitHub 上的主線") };
        if undo.steps.iter().any(|s| !has_commit(root, &s.to) || !is_ancestor(root, &s.from, &main.sha)) {
            return stopped("主線的紀錄被改寫過，找不到當時的修改");
        }
        let Some(place) = Place::new(root, &main.sha) else { return stopped("開不了暫時的資料夾，紀錄在 ~/.wall/wall.log") };
        let dir = place.dir.as_path();

        for step in &undo.steps {
            // 做一個「從 from 變成 to」的 commit，再把它疊到主線上。後來別人改的部分會留著。
            let made = try_git(dir, &["commit-tree", &format!("{}^{{tree}}", step.to), "-p", &step.from, "-m", word], Opts::default());
            if !made.ok {
                return stopped(format!("Git 沒辦法{word}：{}", made.err.lines().last().unwrap_or_default()));
            }
            if try_git(dir, &["cherry-pick", "--no-commit", made.text().trim()], Opts { secs: 120, ..Default::default() }).ok {
                continue;
            }
            let list = git(dir, &["diff", "--name-only", "--diff-filter=U", "-z"]).unwrap_or_default();
            let (locks, clash): (Vec<&str>, Vec<&str>) = list.split('\0').filter(|f| !f.is_empty()).partition(|f| lock_file(f));
            if !clash.is_empty() || locks.is_empty() {
                let files = clash.iter().take(3).copied().collect::<Vec<_>>().join("、");
                return stopped(format!("後來又有人改了同一個地方{}，不能自動{word}。請跟 AI 說「{word}任務『{}』，保留後來的修改」", if files.is_empty() { String::new() } else { format!("（{files}）") }, undo.title));
            }
            // 只有鎖定檔衝突：先用主線的，等一下檢查時會重新產生。
            for args in [&["checkout", "--ours", "--"][..], &["add", "--"]] {
                try_git(dir, &[args, &locks].concat(), Opts::default());
            }
        }
        if git(dir, &["diff", "--cached", "--quiet"]).is_some() {
            return Ok(Outcome { state: "merged", note: if undo.back { "主線上已經有這些修改了" } else { "主線上已經沒有這些修改了" }.into(), nothing: true, ..fail("") });
        }

        let mut ran = vec![];
        for c in checks(root, dir, config, say) {
            let label = plain(&c);
            say(&format!("檢查：{label}"));
            if !run_command(dir, &c, &root.join(UNDO_LOG)) {
                return stopped(format!("{word}之後檢查沒過（{label}），所以沒有動主線。紀錄在 {UNDO_LOG}"));
            }
            ran.push(label);
        }
        let locks: Vec<String> = dirty(dir).into_iter().map(|d| d.file).filter(|f| lock_file(f)).collect();
        if !locks.is_empty() {
            git(dir, &[vec!["add".into(), "--".into()], locks].concat());
        }
        let saved = try_git(dir, &["commit", "--no-verify", "-m", &format!("{word}：{}", undo.title)], Opts::default());
        if !saved.ok {
            return stopped(format!("存檔沒有成功：{}", saved.err.lines().last().unwrap_or_default()));
        }

        say("推上 GitHub");
        let name = main.short(base);
        let push = try_git(dir, &["push", "origin", &format!("HEAD:refs/heads/{name}")], Opts { secs: 120, env: &[("WALL_PUSH", "1")], ..Default::default() });
        fetch_main(root, base, 60);
        if push.ok {
            let note = if ran.is_empty() { "沒有檢查（專案沒有測試，也沒有 build）".into() } else { format!("{} 通過", ran.join("、")) };
            return Ok(Outcome { state: "merged", note, ..fail("") });
        }
        if main_ref(root, base).is_some_and(|m| m.sha == main.sha) {
            return stopped(format!("GitHub 不讓這台電腦直接推到 {name}（可能是分支保護或權限）"));
        }
        // 剛好有人先推了：從他的版本重做一次。
    }
    stopped("一直有人同時在推，請等一下再試")
}

/// 暫時的資料夾裡沒有套件和 .env，檢查前先補上。
fn checks(root: &Path, dir: &Path, config: &Config, say: Say) -> Vec<Check> {
    let mut list = find_checks(dir, config.check.as_deref());
    let mut folders: Vec<String> = list.iter().map(|c| c.cwd.clone()).chain([String::new()]).collect();
    folders.sort();
    folders.dedup();
    for cwd in &folders {
        let (from, to) = (root.join(cwd), dir.join(cwd));
        for name in [".env", ".env.local", ".env.test"] {
            if from.join(name).is_file() && !to.join(name).exists() {
                let _ = fs::copy(from.join(name), to.join(name));
            }
        }
        if to.join("package.json").is_file() && from.join("node_modules").is_dir() {
            let command = format!("{} install", package_manager(&to));
            say(&format!("安裝套件：{command}"));
            run_command(dir, &Check { command, cwd: cwd.clone() }, &root.join(UNDO_LOG));
        }
    }
    // Python 的虛擬環境留在原本的專案裡，直接用那一個。
    let own = find_checks(root, config.check.as_deref());
    for c in list.iter_mut().filter(|c| c.command.contains(" -m ")) {
        if let Some(same) = own.iter().find(|o| o.cwd == c.cwd && o.command.starts_with('"')) {
            c.command = same.command.clone();
        }
    }
    list
}

/// 還原，並把過程回報給協作牆。
pub fn undo_and_report(repo: &Repo, config: &Config, undo: &Undo) {
    let report = |state: &str, note: &str| {
        let main = main_ref(&repo.root, config.base.as_deref()).map(|m| m.sha);
        let news = serde_json::json!({ "id": undo.id, "state": state, "note": note, "main": main });
        sync(repo, config, Extra::watch(20_000).with("undone", news)).map(|_| ()).inspect_err(|err| log(&format!("還原回報失敗：{err}")))
    };
    let done = work(repo, config, undo, &|note| {
        let _ = report("running", note);
    })
    .unwrap_or_else(|err| fail(err.to_string()));
    let state = if done.state == "merged" { "done" } else { "failed" };
    // 主線可能已經改了，一定要讓協作牆知道。
    for _ in 0..3 {
        if report(state, &done.note).is_ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_secs(3));
    }
}
