//! 從 AI 工具準備執行的動作，算出檔案會變成什麼樣子。
use crate::diff::tidy;
use crate::git::resolve;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

pub struct Edit {
    pub path: PathBuf,
    pub before: Option<String>,
    pub after: Option<String>,
}

fn read(file: &Path) -> Option<String> {
    fs::read(file).ok().map(|b| tidy(&String::from_utf8_lossy(&b)))
}
fn text(v: &Value) -> String {
    tidy(v.as_str().unwrap_or_default())
}

/// 算不出來就回傳空的，交給事後掃描。
pub fn proposed(cwd: &Path, tool: &str, input: &Value) -> Vec<Edit> {
    if tool == "apply_patch" {
        let patch = ["command", "patch", "input"].iter().find_map(|k| input[*k].as_str()).unwrap_or_default();
        return apply_patch(cwd, patch);
    }
    let Some(file) = input["file_path"].as_str().or(input["notebook_path"].as_str()) else { return vec![] };
    let path = resolve(cwd, file);
    let before = read(&path);
    let one = |before, after| vec![Edit { path: path.clone(), before, after: Some(after) }];
    match tool {
        "Write" => one(before, text(&input["content"])),
        // 筆記本的儲存格沒辦法對應到行，整個檔案一起登記。
        "NotebookEdit" => one(None, String::new()),
        "Edit" | "MultiEdit" => {
            let mut after = before.clone().unwrap_or_default();
            let single = std::slice::from_ref(input);
            for e in if tool == "MultiEdit" { input["edits"].as_array().map_or(&[][..], |l| l) } else { single } {
                let (from, to) = (text(&e["old_string"]), text(&e["new_string"]));
                if from.is_empty() {
                    if before.as_ref().is_none_or(|b| b.trim().is_empty()) {
                        after = to;
                    }
                } else if e["replace_all"] == true {
                    after = after.replace(&from, &to);
                } else {
                    after = after.replacen(&from, &to, 1);
                }
            }
            one(before, after)
        }
        _ => vec![],
    }
}

/// Codex 的修改格式：每個檔案一段，用前後文定位，沒有行號。
pub fn apply_patch(cwd: &Path, patch: &str) -> Vec<Edit> {
    let patch = tidy(patch);
    let lines: Vec<&str> = patch.split('\n').collect();
    let mut edits: Vec<Edit> = vec![];
    fn open(edits: &mut Vec<Edit>, cwd: &Path, name: &str) -> usize {
        let path = resolve(cwd, name.trim());
        edits.iter().position(|e| e.path == path).unwrap_or_else(|| {
            let before = read(&path);
            edits.push(Edit { path, after: before.clone(), before });
            edits.len() - 1
        })
    }
    let header = |l: &str| ["Add", "Update", "Delete"].iter().find_map(|a| l.strip_prefix(&format!("*** {a} File: ")).map(|n| (*a, n.to_string())));
    let mut i = 0;
    while i < lines.len() {
        let found = header(lines[i]);
        i += 1;
        let Some((action, name)) = found else { continue };
        let edit = open(&mut edits, cwd, &name);
        let mut moved = None;
        let mut body = vec![];
        while i < lines.len() && header(lines[i]).is_none() && !lines[i].starts_with("*** End Patch") {
            match lines[i].strip_prefix("*** Move to: ") {
                Some(to) => moved = Some(open(&mut edits, cwd, to)),
                None => body.push(lines[i]),
            }
            i += 1;
        }
        let after = match action {
            "Delete" => None,
            "Add" => Some(body.iter().filter_map(|l| l.strip_prefix('+')).collect::<Vec<_>>().join("\n") + "\n"),
            _ => Some(apply_hunks(edits[edit].after.as_deref().unwrap_or_default(), &body)),
        };
        match moved {
            Some(to) => {
                edits[edit].after = None;
                edits[to].after = after;
            }
            None => edits[edit].after = after,
        }
    }
    edits
}

#[derive(Default)]
struct Hunk<'a> {
    anchor: &'a str,
    from: Vec<&'a str>,
    to: Vec<&'a str>,
}

fn apply_hunks(text: &str, body: &[&str]) -> String {
    let source: Vec<&str> = text.split('\n').collect();
    let mut hunks: Vec<Hunk> = vec![];
    for line in body {
        if let Some(anchor) = line.strip_prefix("@@") {
            hunks.push(Hunk { anchor: anchor.trim(), ..Default::default() });
            continue;
        }
        if line.starts_with("*** End of File") {
            continue;
        }
        if hunks.is_empty() {
            hunks.push(Hunk::default());
        }
        let h = hunks.last_mut().unwrap();
        if let Some(l) = line.strip_prefix('+') {
            h.to.push(l);
        } else if let Some(l) = line.strip_prefix('-') {
            h.from.push(l);
        } else {
            let l = line.strip_prefix(' ').unwrap_or(line);
            h.from.push(l);
            h.to.push(l);
        }
    }
    let mut out: Vec<&str> = vec![];
    let mut at = 0;
    for mut h in hunks {
        if h.from.is_empty() && h.to.is_empty() {
            continue;
        }
        let start = if h.anchor.is_empty() { at } else { seek(&source, &[h.anchor], at).map_or(at, |n| n + 1) };
        let mut pos = if h.from.is_empty() { Some(source.len() - usize::from(source.last() == Some(&""))) } else { seek(&source, &h.from, start) };
        if pos.is_none() && h.from.last() == Some(&"") {
            h.from.pop();
            if h.to.last() == Some(&"") {
                h.to.pop();
            }
            pos = seek(&source, &h.from, start);
        }
        let Some(pos) = pos.filter(|p| *p >= at) else { continue }; // 對不上：Codex 自己也會失敗，不用擋
        out.extend(&source[at..pos]);
        out.extend(&h.to);
        at = pos + h.from.len();
    }
    out.extend(&source[at..]);
    out.join("\n")
}

/// 跟 Codex 一樣，先完全比對，再忽略行尾、前後空白。
fn seek(source: &[&str], want: &[&str], from: usize) -> Option<usize> {
    let norms: [fn(&str) -> &str; 3] = [|s| s, str::trim_end, str::trim];
    norms.iter().find_map(|norm| (from..(source.len() + 1).saturating_sub(want.len())).find(|i| want.iter().enumerate().all(|(k, w)| norm(source[i + k]) == norm(w))))
}
