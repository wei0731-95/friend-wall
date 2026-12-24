//! 拿最新主線、開分支、把決定寫進 PLAN.md。
use crate::git::{Opts, Repo, fetch_main, git, is_ancestor, main_ref, midway, read_blobs, status, try_git};
use crate::major::{LOG_TITLE, re};
use crate::state::{Config, log, random_hex, space};
use crate::sync::Record;
use regex::Regex;
use std::sync::LazyLock;

re!(PACKAGE_LIST, r"(^|/)(package\.json|requirements[^/]*\.txt|pyproject\.toml)$");

/// 把最新主線拿進來。有沒存好的修改就不動，只回報：latest、dirty 或 conflict。
pub fn take_main(repo: &Repo, config: &Config) -> Option<&'static str> {
    let root = repo.root.as_path();
    let main = main_ref(root, config.base.as_deref())?;
    let head = repo.head.as_deref()?;
    if repo.branch == "HEAD" || midway(repo) {
        return None;
    }
    if is_ancestor(root, &main.sha, head) {
        return Some("latest");
    }
    if status(root).as_deref() != Some("") {
        return Some("dirty");
    }
    if !try_git(root, &["merge", "-m", "合併最新主線", &main.sha], Opts::default()).ok {
        git(root, &["merge", "--abort"]);
        return Some("conflict");
    }
    let list = git(root, &["diff", "--name-only", head, "HEAD"]).unwrap_or_default();
    let state = space(root);
    let packages = list.lines().any(|f| PACKAGE_LIST.is_match(f)) || state.text("news").is_some_and(|t| t.contains("套件"));
    let more = if packages { "套件清單也變了，執行前先重新安裝套件。" } else { "" };
    state.write("news", &format!("協作牆已經把最新主線拿進來，{} 個檔案有更新，之前讀過的檔案請重新讀取。{more}", list.lines().count()));
    Some("latest")
}

/// 任務一開始就從最新主線開自己的分支。使用者已經在別的分支上就不動。
pub fn open_branch(repo: &mut Repo, config: &Config, title: &str) -> Option<String> {
    let root = repo.root.clone();
    let main = main_ref(&root, config.base.as_deref())?;
    let head = repo.head.clone()?;
    if midway(repo) {
        return None;
    }
    let clean = status(&root).as_deref() == Some("");
    let behind = is_ancestor(&root, &head, &main.sha);
    // 上一個任務的分支已經併回去了，也算可以重新開始。
    let finished = repo.branch.starts_with("wall/") && clean && behind;
    if repo.branch != main.short(config.base.as_deref()) && !finished {
        return None;
    }
    let words: Vec<String> = title.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_lowercase).collect();
    let slug: String = words.join("-").chars().take(30).collect();
    let slug = slug.trim_end_matches('-');
    let name = format!("wall/{slug}{}{}", if slug.is_empty() { "" } else { "-" }, random_hex(3));
    let from = if clean && behind { main.sha } else { head.clone() };
    let made = try_git(&root, &["switch", "--no-track", "-c", &name, &from], Opts::default());
    if !made.ok {
        log(&format!("沒有開分支：{}", made.err));
        return None;
    }
    if finished {
        git(&root, &["branch", "-d", &repo.branch]);
    }
    let moved = if from == head { "" } else { "內容是最新的主線，之前讀過的檔案請重新讀取。" };
    let said = format!("已經開好這次任務的分支 {name}。{moved}直接在這裡改，不用再開分支。");
    repo.branch = name;
    repo.head = Some(from);
    Some(said)
}

/// 把決定寫進主線的 PLAN.md。不碰工作目錄：直接在 Git 裡做一個 commit 推上去。
pub fn write_records(repo: &Repo, config: &Config, records: &[Record]) -> bool {
    let index = std::env::temp_dir().join(format!("wall-index-{}", random_hex(6)));
    let done = push_records(repo, config, records, &index.to_string_lossy()).unwrap_or(false);
    let _ = std::fs::remove_file(index);
    if !done {
        log("決定沒有寫進 PLAN.md，一小時後再試");
    }
    done
}

fn push_records(repo: &Repo, config: &Config, records: &[Record], index: &str) -> Option<bool> {
    let root = repo.root.as_path();
    let base = config.base.as_deref();
    let step = |args: &[&str], env: &[(&str, &str)], input: &str| {
        let out = try_git(root, args, Opts { env, input: input.as_bytes(), ..Default::default() });
        out.ok.then(|| out.text().trim().to_string())
    };
    for _ in 0..3 {
        fetch_main(root, base, 30);
        let main = main_ref(root, base).filter(|m| m.remote())?;
        let old = read_blobs(root, &[(&main.sha, "PLAN.md")]).remove(0);
        let fresh: Vec<&Record> = records.iter().filter(|r| !old.as_ref().is_some_and(|t| t.contains(&format!("協作牆 #{}）", r.id)))).collect();
        if fresh.is_empty() {
            return Some(true);
        }
        let text = plan_text(old.as_deref(), &fresh.iter().map(|r| r.text.as_str()).collect::<Vec<_>>().join("\n"));
        let env = [("GIT_INDEX_FILE", index)];
        let blob = step(&["hash-object", "-w", "--stdin"], &[], &text)?;
        step(&["read-tree", &main.sha], &env, "")?;
        step(&["update-index", "--add", "--cacheinfo", &format!("100644,{blob},PLAN.md")], &env, "")?;
        let tree = step(&["write-tree"], &env, "")?;
        let commit = step(&["commit-tree", &tree, "-p", &main.sha, "-m", &format!("PLAN.md：記錄 {} 個決定", fresh.len())], &[], "")?;
        if step(&["push", "origin", &format!("{commit}:refs/heads/{}", main.short(base))], &[("WALL_PUSH", "1")], "").is_some() {
            fetch_main(root, base, 30);
            return Some(true);
        }
    }
    Some(false)
}

/// 新的紀錄放在標題正下方
fn plan_text(old: Option<&str>, lines: &str) -> String {
    match old {
        None => format!("# 計劃\n\n{LOG_TITLE}\n\n{lines}\n"),
        Some(old) => match old.split_once(LOG_TITLE) {
            None => format!("{}\n\n{LOG_TITLE}\n\n{lines}\n", old.trim_end()),
            Some((before, after)) => {
                let after = after.trim_start();
                let gap = if after.starts_with("- ") || after.is_empty() { "\n" } else { "\n\n" };
                format!("{before}{LOG_TITLE}\n\n{lines}{gap}{after}")
            }
        },
    }
}

#[cfg(test)]
#[test]
fn 紀錄放在標題下面() {
    assert_eq!(plan_text(None, "- a"), "# 計劃\n\n## 決定紀錄\n\n- a\n");
    assert_eq!(plan_text(Some("# 目標\n做網站\n"), "- a"), "# 目標\n做網站\n\n## 決定紀錄\n\n- a\n");
    assert_eq!(plan_text(Some("# 計劃\n\n## 決定紀錄\n\n- a\n\n## 其他\n"), "- b"), "# 計劃\n\n## 決定紀錄\n\n- b\n- a\n\n## 其他\n");
    assert_eq!(plan_text(Some("## 決定紀錄\n\n## 其他\n"), "- b"), "## 決定紀錄\n\n- b\n\n## 其他\n");
}
