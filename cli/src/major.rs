//! 要先問過隊友的修改：增刪套件、資料庫結構、環境設定、權限、一次刪很多檔案，還有改 PLAN.md。
use crate::diff::hunks;
use crate::state::sha256;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeSet;
use std::sync::LazyLock;

/// before 是分支出去時的內容，after 是現在的內容；None 代表沒有這個檔案。
pub struct Change {
    pub file: String,
    pub before: Option<String>,
    pub after: Option<String>,
}
#[derive(Serialize, Debug, PartialEq)]
pub struct Item {
    pub key: String,
    pub hash: String,
    pub file: String,
    pub text: String,
}
#[derive(Serialize)]
pub struct PlanEdit {
    pub hash: String,
    pub lines: Vec<String>,
}

macro_rules! re {
    ($name:ident, $text:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($text).unwrap());
    };
}
pub(crate) use re;

const MANY: usize = 5;
re!(DB_FILE, r"(?i)(^|/)(migrations?|drizzle)/|(^|/)schema\.(prisma|sql|rb)$");
re!(DB_SQL, r"(?i)\b(create|alter|drop)\s+(or\s+replace\s+)?(table|type|policy|(unique\s+)?index|view|schema|function|trigger)\b|\brow\s+level\s+security\b");
re!(ENV_FILE, r"(?i)(^|/)(\.env[^/]*|Dockerfile[^/]*|(docker-)?compose[^/]*\.ya?ml|Procfile|(vercel|railway)\.json|(netlify|fly|railway|wrangler)\.(toml|jsonc?))$|^\.github/workflows/");
re!(ACCESS_FILE, r"(?i)(^|/)((permissions?|roles?|rbac|acl|polic(y|ies)|authorization|access[-_]?control|auth\.config)\.[a-z]+|middleware\.[jt]s|CODEOWNERS|[^/]+\.rules)$");
re!(REQUIREMENTS, r"(?i)^requirements[^/]*\.(txt|in)$");
re!(PIP_NAME, r"^\s*([A-Za-z0-9][A-Za-z0-9_.-]*)");
re!(COMMENT, r"(^|\s)#.*$");
re!(HEADER, r"^\[+\s*(.+?)\s*\]+$");
re!(SINGLE, r"(?:^|\.)(?:dev-|build-)?dependencies\.([A-Za-z0-9_-]+)$");
re!(CARGO_DEPS, r"(^|\.)(dev-|build-)?dependencies$");
re!(PIPFILE_DEPS, r"^(dev-)?packages$");
re!(POETRY_DEPS, r"^tool\.poetry\..*dependencies$");
re!(KEY, r#"^"?([A-Za-z0-9_.-]+)"?\s*="#);
re!(PY_GROUPS, r"^(project\.optional-dependencies|dependency-groups)$");
re!(QUOTED, r#"["']\s*([A-Za-z0-9][A-Za-z0-9_.-]*)[^"']*["']"#);
re!(LOG_LINE, r"（[^（）]*協作牆 #\d+）\s*$");

/// 套件清單裡有哪些套件。只看有沒有，不看版本。
fn packages(file: &str, text: Option<&str>) -> Option<BTreeSet<String>> {
    let name = file.rsplit('/').next()?;
    let text = text.unwrap_or_default();
    let mut found = BTreeSet::new();
    if name == "package.json" {
        // 改到一半，還不是完整的 JSON，就先不看。
        let json: Value = if text.is_empty() { Value::Null } else { serde_json::from_str(text).ok()? };
        for field in ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] {
            found.extend(json[field].as_object().into_iter().flat_map(|o| o.keys().cloned()));
        }
        return Some(found);
    }
    if REQUIREMENTS.is_match(name) {
        found.extend(text.lines().filter_map(|l| PIP_NAME.captures(l)).map(|c| c[1].to_lowercase()));
        return Some(found);
    }
    if !["Cargo.toml", "pyproject.toml", "Pipfile"].contains(&name) {
        return None;
    }
    let mut section = String::new();
    let mut list = false;
    for raw in text.lines() {
        let line = COMMENT.replace(raw, "").trim().to_string();
        if let Some(header) = HEADER.captures(&line).filter(|_| !list) {
            section = header[1].replace('"', "");
            if let Some(single) = SINGLE.captures(&section).filter(|_| name == "Cargo.toml") {
                found.insert(single[1].into());
            }
            continue;
        }
        let deps = match name {
            "Cargo.toml" => &CARGO_DEPS,
            "Pipfile" => &PIPFILE_DEPS,
            _ => &POETRY_DEPS,
        };
        let key = KEY.captures(&line).map(|c| c[1].to_string());
        if let Some(key) = key.as_ref().filter(|k| *k != "python" && deps.is_match(&section)) {
            found.insert(key.split('.').next().unwrap_or_default().to_lowercase());
        }
        // pyproject 的 dependencies = ["requests>=2", …]，可能分很多行
        if name == "pyproject.toml" && (section == "project" && key.as_deref() == Some("dependencies") || PY_GROUPS.is_match(&section) && key.is_some()) {
            list = true;
        }
        if list {
            found.extend(QUOTED.captures_iter(&line).map(|c| c[1].to_lowercase()));
            list = !line.trim_end_matches(',').trim_end().ends_with(']');
        }
    }
    Some(found)
}

fn changed_lines(before: Option<&str>, after: Option<&str>) -> Vec<String> {
    let (a, b): (Vec<&str>, Vec<&str>) = (before.unwrap_or_default().split('\n').collect(), after.unwrap_or_default().split('\n').collect());
    let mut out = vec![];
    for (x, n, y, m) in hunks(&a, &b) {
        let mut push = |mark: char, list: &[&str]| out.extend(list.iter().map(|l| l.trim()).filter(|l| !l.is_empty()).map(|l| format!("{mark} {l}")));
        push('-', &a[x..x + n]);
        push('+', &b[y..y + m]);
    }
    out
}
/// 只算改掉的行，合併主線帶進來的其他內容不會讓大家重新投票。
fn fingerprint(lines: &[impl AsRef<str>]) -> String {
    sha256(lines.iter().map(|l| l.as_ref()).collect::<Vec<_>>().join("\n"))[..32].into()
}

pub fn major_items(changes: &[Change]) -> Vec<Item> {
    let mut items = vec![];
    for Change { file, before, after } in changes {
        let mut add = |key: String, hash: String, text: String| items.push(Item { key, hash, file: file.clone(), text });
        let (before, after) = (before.as_deref(), after.as_deref());
        if let (Some(was), Some(is)) = (packages(file, before), packages(file, after)) {
            is.difference(&was).for_each(|p| add(format!("add:{file}:{p}"), String::new(), format!("加入套件 {p}")));
            was.difference(&is).for_each(|p| add(format!("remove:{file}:{p}"), String::new(), format!("移除套件 {p}")));
            continue;
        }
        let sql = file.to_ascii_lowercase().ends_with(".sql");
        if !(sql || DB_FILE.is_match(file) || ENV_FILE.is_match(file) || ACCESS_FILE.is_match(file)) {
            continue;
        }
        let lines = changed_lines(before, after);
        let what = if DB_FILE.is_match(file) || sql && DB_SQL.is_match(&lines.join("\n")) {
            "改資料庫結構"
        } else if ENV_FILE.is_match(file) {
            "改環境設定"
        } else if ACCESS_FILE.is_match(file) {
            "改登入或權限"
        } else {
            continue;
        };
        if !lines.is_empty() {
            add(format!("file:{file}"), fingerprint(&lines), format!("{what} {file}"));
        }
    }
    let mut deleted: Vec<&String> = changes.iter().filter(|c| c.after.is_none() && c.before.is_some()).map(|c| &c.file).collect();
    deleted.sort();
    if deleted.len() > MANY {
        let hash = fingerprint(&deleted);
        items.extend(deleted.iter().take(50).map(|file| Item { key: format!("delete:{file}"), hash: hash.clone(), file: file.to_string(), text: format!("一次刪除 {} 個檔案", deleted.len()) }));
    }
    items
}

pub const LOG_TITLE: &str = "## 決定紀錄";

/// PLAN.md 改了什麼。協作牆自己寫進去的紀錄不算，不然會無限循環。
pub fn plan_edit(changes: &[Change]) -> Option<PlanEdit> {
    let change = changes.iter().find(|c| c.file == "PLAN.md")?;
    let mut lines = changed_lines(change.before.as_deref(), change.after.as_deref());
    lines.retain(|l| !LOG_LINE.is_match(l) && &l[2..] != LOG_TITLE);
    if lines.is_empty() {
        return None;
    }
    let hash = fingerprint(&lines);
    lines.truncate(80);
    Some(PlanEdit { hash, lines })
}
