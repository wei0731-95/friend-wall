//! 併回主線：存檔、檢查、合併最新主線、再檢查一次、推上 GitHub。任何一步不成功，兩邊的修改都原封不動。
use crate::checks::{Check, find_checks, package_manager, run_command};
use crate::git::{self, Opts, Repo, dirty, fetch_main, find_repo, git, head, is_ancestor, main_ref, midway, try_git};
use crate::major::re;
use crate::proc::alive;
use crate::state::{Config, Res, log, read_config, space};
use crate::sync::{Extra, sync, tracked};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::LazyLock;

pub struct Outcome {
    /// failed、gated（等人同意）或 merged
    pub state: &'static str,
    pub note: String,
    /// 要貼「需要幫忙」時的標題
    pub help: Option<String>,
    pub nothing: bool,
    /// 併回前後的主線版本，之後要還原時用
    pub range: Option<(String, String)>,
}
pub fn fail(note: impl Into<String>) -> Outcome {
    Outcome { state: "failed", note: note.into(), help: None, nothing: false, range: None }
}
fn help(title: String, note: impl Into<String>) -> Outcome {
    Outcome { help: Some(title), ..fail(note) }
}

// 這些檔案常常放密碼或金鑰，不能自動 commit。範本（.env.example）可以。
re!(SECRET, r"(?i)(^|/)(\.env(\.[^/]+)?|[^/]*\.(pem|p12|pfx|keystore)|id_(rsa|ed25519|ecdsa)|credentials\.json|service[-_]?account[^/]*\.json)$");
re!(TEMPLATE, r"(?i)\.env\.(example|sample|template)$");
pub fn secret(file: &str) -> bool {
    SECRET.is_match(file) && !TEMPLATE.is_match(file)
}
// 由工具產生的套件鎖定檔：檢查時會被更新，衝突時重新產生就好。
re!(LOCK, r"(^|/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock)$");
re!(PACKAGES, r"(^|/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$");
re!(PROGRAM, r#"^"[^"]*[\\/]"#);
pub fn lock_file(file: &str) -> bool {
    LOCK.is_match(file)
}
/// 給人看的指令：不要整串路徑
pub fn plain(c: &Check) -> String {
    let command = PROGRAM.replace(&c.command, "\"").replace('"', "");
    if c.cwd.is_empty() { command } else { format!("{command}（{}）", c.cwd) }
}
pub const CHECK_LOG: &str = ".wall/local/check.log";

#[derive(Serialize, Deserialize)]
pub struct Lock {
    pub pid: u32,
}
/// 正在併回主線時，AI 先不要改檔。
pub fn merging(root: &Path) -> bool {
    let state = space(root);
    state.read::<Lock>("merging").is_some_and(|lock| state.age("merging.json") < 3600.0 && alive(lock.pid))
}

pub type Say<'a> = &'a dyn Fn(&str);

pub fn merge_work(root: &Path, say: Say) -> Outcome {
    let state = space(root);
    if merging(root) {
        return fail("已經有另一個程式正在併回主線");
    }
    state.write("merging", &Lock { pid: std::process::id() });
    let done = match find_repo(root).and_then(|r| read_config(&r.root).map(|c| (r, c))) {
        Some((repo, config)) => steps(&repo, &config, say).unwrap_or_else(|err| {
            log(&format!("merge: {err}"));
            fail(format!("連不上協作牆，先不併：{err}"))
        }),
        None => fail("這個專案沒有接協作牆"),
    };
    state.remove("merging");
    done
}

struct Ran {
    failed: Option<String>,
    ran: Vec<String>,
}

fn steps(repo: &Repo, config: &Config, say: Say) -> Res<Outcome> {
    let root = repo.root.as_path();
    let base = config.base.as_deref();
    if repo.branch == "HEAD" || repo.head.is_none() {
        return Ok(fail("現在不在任何分支上，請先切到你的分支"));
    }
    if midway(repo) {
        return Ok(fail("有一個合併或 rebase 做到一半，請先處理完"));
    }
    say("抓最新的主線");
    if !fetch_main(root, base, 60) {
        return Ok(fail("連不上 GitHub，或沒有權限。請在終端機執行 git fetch 看看原因"));
    }
    let Some(mut main) = main_ref(root, base).filter(|m| m.remote()) else { return Ok(fail("找不到 GitHub 上的主線")) };
    let name = main.short(base);

    let unsaved = dirty(root);
    let secrets: Vec<&str> = unsaved.iter().map(|d| d.file.as_str()).filter(|f| secret(f)).take(3).collect();
    if !secrets.is_empty() {
        return Ok(fail(format!("{} 可能有密碼或金鑰，沒有自動加入。請先加到 .gitignore", secrets.join("、"))));
    }
    if !unsaved.is_empty() {
        let title = sync(repo, config, Extra::watch(0))?.and_then(|a| a.title).unwrap_or("更新".into());
        git(root, &["add", "-A"]);
        let state = space(root);
        let mut args = vec!["commit", "-m", &title];
        let summary = state.text("summary");
        args.extend(summary.iter().flat_map(|s| ["-m", s.as_str()]));
        let saved = try_git(root, &args, Opts { secs: 300, ..Default::default() });
        state.remove("summary");
        if !saved.ok {
            return Ok(fail(format!("存檔（commit）沒有成功：{}", saved.err.lines().last().unwrap_or("請在終端機執行 git commit 看原因"))));
        }
    }
    if is_ancestor(root, &head(root), &main.sha) {
        return Ok(Outcome { state: "merged", nothing: true, ..fail("沒有要併的修改") });
    }

    // 送出目前的內容，確定沒有還在等人同意的決定。連不上就不併。
    let now = Repo { head: Some(head(root)), ..repo.clone() };
    let Some(gate) = sync(&now, config, Extra::watch(20_000).force())?.and_then(|a| a.gate) else {
        return Ok(fail("沒辦法確認有沒有要等的決定，請再試一次"));
    };
    if !gate.is_empty() {
        return Ok(Outcome { state: "gated", ..fail(gate.join("；")) });
    }

    let log_file = root.join(CHECK_LOG);
    let _ = std::fs::remove_file(&log_file);
    let check = |when: &str| -> Ran {
        let mut ran = vec![];
        for c in find_checks(root, config.check.as_deref()) {
            let label = plain(&c);
            say(&format!("{when}：{label}"));
            if !run_command(root, &c, &log_file) {
                return Ran { failed: Some(label), ran };
            }
            ran.push(label);
        }
        // 檢查時更新的鎖定檔就是剛剛測過的內容，一起併回去，不然主線會缺一塊。
        let locks: Vec<String> = dirty(root).into_iter().map(|d| d.file).filter(|f| LOCK.is_match(f)).collect();
        if !locks.is_empty() {
            git(root, &[vec!["add".into(), "--".into()], locks].concat());
            try_git(root, &["commit", "-m", "更新套件鎖定檔"], Opts::default());
        }
        Ran { failed: None, ran }
    };
    let broken = |what: String| help(format!("檢查沒過：{what}"), format!("紀錄在 {CHECK_LOG}"));

    let mut checked: Vec<String> = vec![];
    let mut tested = String::new();
    for round in 0..3 {
        if !is_ancestor(root, &main.sha, &head(root)) {
            // 先確定自己這邊是好的，合併後壞掉才知道是兩邊不合。
            if round == 0 && let Some(what) = check("檢查").failed {
                return Ok(broken(what));
            }
            let before = head(root);
            let merged = try_git(root, &["merge", "-m", "合併最新主線", &main.sha], Opts { secs: 120, ..Default::default() });
            if !merged.ok {
                let list = git(root, &["diff", "--name-only", "--diff-filter=U", "-z"]).unwrap_or_default();
                let files: Vec<&str> = list.split('\0').filter(|f| !f.is_empty()).collect();
                let step = |args: &[&str]| try_git(root, &[args, &files].concat(), Opts::default()).ok;
                // 只有鎖定檔衝突：先用主線的，等一下安裝和檢查時會補上這邊的套件。
                let solved = !files.is_empty() && files.iter().all(|f| LOCK.is_match(f)) && step(&["checkout", "--theirs", "--"]) && step(&["add", "--"]) && try_git(root, &["commit", "--no-edit"], Opts::default()).ok;
                if !solved {
                    git(root, &["merge", "--abort"]);
                    if files.is_empty() {
                        return Ok(fail(format!("合併主線沒有成功：{}", merged.err.lines().next().unwrap_or_default())));
                    }
                    let clash: Vec<&str> = files.into_iter().filter(|f| !LOCK.is_match(f)).take(5).collect();
                    return Ok(help(format!("和主線的新內容衝突：{}", clash.join("、")), format!("兩邊的修改都還在。請跟 AI 說「合併 origin/{name}，處理衝突」，處理好再併一次")));
                }
            }
            refresh_packages(root, &before, &log_file, say);
        }
        if tested != head(root) {
            let start = head(root);
            let result = check(if round > 0 || !checked.is_empty() { "合併主線後再檢查一次" } else { "檢查" });
            tested = head(root);
            if git(root, &["diff", "--name-only", &start, &tested]).is_some_and(|t| t.lines().any(|f| !LOCK.is_match(f))) {
                return Ok(fail("檢查的時候檔案又被改了，請再按一次"));
            }
            if let Some(what) = result.failed {
                return Ok(broken(what));
            }
            checked = result.ran;
        }
        let touched: Vec<String> = dirty(root).into_iter().filter(|d| !d.untracked && tracked(&d.file)).map(|d| format!("（{}）", d.file)).collect();
        if head(root) != tested || !touched.is_empty() {
            return Ok(fail(format!("檢查的時候檔案又被改了{}，請再按一次", touched.first().map_or("", |s| s))));
        }

        say("推上 GitHub");
        let push = try_git(root, &["push", "origin", &format!("{tested}:refs/heads/{name}")], Opts { secs: 120, env: &[("WALL_PUSH", "1")], ..Default::default() });
        fetch_main(root, base, 60);
        if push.ok {
            let note: String = if checked.is_empty() { "沒有檢查（專案沒有測試，也沒有 build）".into() } else { format!("{} 通過", checked.join("、")) };
            return Ok(Outcome { state: "merged", range: Some((main.sha, tested)), ..fail(note) });
        }
        let Some(next) = main_ref(root, base) else { return Ok(fail("找不到 GitHub 上的主線")) };
        if next.sha == main.sha {
            let branch = if repo.branch == name { format!("wall/{}", &tested[..7]) } else { repo.branch.clone() };
            let saved = try_git(root, &["push", "origin", &format!("HEAD:refs/heads/{branch}")], Opts { secs: 120, ..Default::default() });
            return Ok(fail(format!("GitHub 不讓這台電腦直接推到 {name}（可能是分支保護或權限）。{}", if saved.ok { "分支已經推上去，請到 GitHub 開 Pull Request" } else { "請在終端機執行 git push 看原因" })));
        }
        // 剛好有人先推了：拿他的版本再合併、再檢查一次。
        main = next;
    }
    Ok(fail("一直有人同時在推，請等一下再試"))
}

/// 隊友加了套件：合併後先安裝，不然檢查一定不會過。
fn refresh_packages(root: &Path, before: &str, log_file: &Path, say: Say) {
    let list = git(root, &["diff", "--name-only", "-z", before, "HEAD"]).unwrap_or_default();
    let folders: BTreeSet<String> = list.split('\0').filter(|f| PACKAGES.is_match(f)).map(|f| f.rsplit_once('/').map_or("", |p| p.0).into()).collect();
    for cwd in folders.into_iter().take(5) {
        let command = format!("{} install", package_manager(&root.join(&cwd)));
        say(&format!("安裝新的套件：{command}"));
        run_command(root, &Check { command, cwd }, log_file);
    }
}

/// 併回主線，並把過程回報給協作牆。
pub fn merge_and_report(root: &Path, show: Say) -> Outcome {
    let report = |state: &str, note: &str, help: Option<&str>, range: Option<&(String, String)>, scan: bool| {
        let Some((repo, config)) = git::find_repo(root).and_then(|r| read_config(&r.root).map(|c| (r, c))) else { return };
        let mut extra = Extra::watch(20_000).with("report", serde_json::json!({ "state": state, "note": note, "help": help, "from": range.map(|r| &r.0), "to": range.map(|r| &r.1) }));
        if scan {
            extra = extra.force();
        }
        if let Err(err) = sync(&repo, &config, extra) {
            log(&format!("回報失敗：{err}"));
        }
    };
    let done = merge_work(root, &|note| {
        show(note);
        report("running", note, None, None, false);
    });
    report(done.state, &done.note, done.help.as_deref(), done.range.as_ref(), done.state == "merged");
    done
}
