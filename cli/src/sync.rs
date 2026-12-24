//! 跟協作牆網站說話，以及掃描這個工作目錄有哪些還沒併回的修改。
use crate::diff::{Unit, is_on_main, pending_units, tidy};
use crate::git::{self, Repo, git, main_ref, merge_base, read_blobs};
use crate::major::{Change, major_items, plan_edit, re};
use crate::state::{Config, Fail, Res, read_login, sha256, space, stop, workspace_id};
use crate::undo::Undo;
use regex::Regex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::LazyLock;
use std::time::{Duration, UNIX_EPOCH};

pub fn agent(ms: u64) -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(Duration::from_millis(ms))).http_status_as_error(false).build().into()
}
/// 整個程式共用一個，才能重複使用已經連好的連線。
static SHARED: LazyLock<ureq::Agent> = LazyLock::new(|| agent(5000));

/// 先在旁邊把加密連線接好，算完要改哪裡時就能直接送出。沒接好也沒關係，到時會自己再連。
pub fn warm(server: &str) {
    let url = format!("{server}/bin/manifest.json");
    std::thread::spawn(move || {
        if let Ok(mut res) = SHARED.get(&url).call() {
            let _ = res.body_mut().read_to_vec();
        }
    });
}

pub fn post<T: DeserializeOwned>(server: &str, route: &str, body: &Value, token: Option<&str>, ms: u64) -> Res<T> {
    let mut req = SHARED.post(format!("{server}/api/cli/{route}")).config().timeout_global(Some(Duration::from_millis(ms))).build();
    if let Some(token) = token {
        req = req.header("authorization", format!("Bearer {token}"));
    }
    let mut res = req.send_json(body).map_err(|e| stop(e.to_string()))?;
    let status = res.status().as_u16();
    let text = res.body_mut().read_to_string().map_err(|e| stop(e.to_string()))?;
    if !(200..300).contains(&status) {
        let said = serde_json::from_str::<Value>(&text).ok().and_then(|v| v["error"].as_str().map(String::from));
        return Err(Fail { message: said.unwrap_or(format!("伺服器回應 {status}")), status });
    }
    serde_json::from_str(&text).map_err(|e| stop(format!("看不懂伺服器的回應：{e}")))
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Claim {
    pub id: i64,
    pub file: String,
    pub unit: String,
    pub hash: Option<String>,
    pub lines: Option<usize>,
    pub main: Option<String>,
    pub branch: String,
    pub mine: bool,
    /// 誰在改，像「amy 的 Claude Code（修正登入）」
    #[serde(default)]
    pub who: String,
    /// 連參數或回傳的寫法都改了，用到它的人也要跟著改
    #[serde(default)]
    pub sig: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub file: String,
    pub unit: String,
    pub who: String,
    pub tool: String,
    pub title: Option<String>,
    pub idle_minutes: i64,
    pub kind: String,
    /// 對方也正在等我：兩邊互等
    pub mutual: bool,
}
#[derive(Deserialize)]
pub struct Record {
    pub id: i64,
    pub text: String,
}
/// 說明在 web/lib/service.ts 的 SyncResult
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub decision: String,
    pub conflicts: Vec<Conflict>,
    pub notices: Vec<String>,
    pub urgent: Vec<String>,
    pub overview: Option<String>,
    pub needs_title: bool,
    pub claims: Vec<Claim>,
    pub main: Option<String>,
    pub busy: bool,
    pub working: bool,
    pub gate: Option<Vec<String>>,
    pub merge: bool,
    pub title: Option<String>,
    pub records: Vec<Record>,
    /// 有人要還原，輪到這台電腦做
    #[serde(default)]
    pub undo: Option<Undo>,
    #[serde(default)]
    pub cli: Option<String>,
}

// 這些檔案由工具產生，衝突時重新產生就好；.wall 是協作牆自己的設定。
re!(GENERATED, r"(^|/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|\.DS_Store|Thumbs\.db|[^/]+\.pyc)$");
re!(FOLDERS, r"^\.wall/|(^|/)(node_modules|__pycache__|\.next|\.venv|venv|\.pytest_cache|target/(debug|release|doc|tmp))/");
pub fn tracked(file: &str) -> bool {
    !GENERATED.is_match(file) && !FOLDERS.is_match(file)
}

const MAX_FILES: usize = 500;

/// 這個工作目錄裡，所有還沒併回主線的修改，以及其中要先問過隊友的部分。
fn pending_work(repo: &Repo, main: &str) -> Value {
    let base = repo.head.as_ref().and_then(|h| merge_base(&repo.root, h, main)).unwrap_or(main.into());
    let mut files = git::changed_files(&repo.root, &base);
    files.retain(|f| tracked(f));
    files.truncate(MAX_FILES);
    let at = |version: &str| read_blobs(&repo.root, &files.iter().map(|f| (version, f.as_str())).collect::<Vec<_>>());
    let olds = at(&base);
    let news = if base == main { olds.clone() } else { at(main) };
    let mut units: Vec<Unit> = vec![];
    let mut changes = vec![];
    for (i, file) in files.iter().enumerate() {
        let full = repo.root.join(file);
        let work = match fs::metadata(&full) {
            Ok(m) if !m.is_file() => continue,
            _ => fs::read(&full).ok().map(|b| tidy(&String::from_utf8_lossy(&b))),
        };
        units.extend(pending_units(file, olds[i].as_deref(), work.as_deref(), news[i].as_deref()));
        if work != news[i].as_deref().map(tidy) {
            changes.push(Change { file: file.clone(), before: olds[i].as_deref().map(tidy), after: work });
        }
    }
    json!({ "units": units, "main": main, "items": major_items(&changes), "plan": plan_edit(&changes) })
}

/// 檢查大家的登記，哪些內容已經出現在主線上。
fn find_merged(root: &Path, claims: &[Claim], main: &str) -> Vec<i64> {
    // 只有主線比登記時更新才算數，免得拿舊的主線誤判。
    let mut newer: HashMap<&str, bool> = HashMap::new();
    let list: Vec<&Claim> = claims
        .iter()
        .filter(|c| c.hash.is_some() && c.main.as_deref().is_some_and(|sha| *newer.entry(sha).or_insert_with(|| sha != main && git::is_ancestor(root, sha, main))))
        .collect();
    let files: Vec<&str> = list.iter().map(|c| c.file.as_str()).collect::<HashSet<_>>().into_iter().collect();
    let texts: HashMap<&str, Option<String>> = files.iter().copied().zip(read_blobs(root, &files.iter().map(|f| (main, *f)).collect::<Vec<_>>())).collect();
    list.iter().filter(|c| is_on_main(&c.file, texts[c.file.as_str()].as_deref(), &c.unit, c.hash.as_deref().unwrap(), c.lines)).map(|c| c.id).collect()
}

/// 分支已經刪掉的登記，本機不可能再有那些修改。
fn find_dropped(repo: &Repo, claims: &[Claim]) -> Vec<i64> {
    let mine: Vec<&Claim> = claims.iter().filter(|c| c.mine && c.branch != "HEAD" && c.branch != repo.branch).collect();
    if mine.is_empty() {
        return vec![];
    }
    let Some(text) = git(&repo.root, &["for-each-ref", "--format=%(refname:short)", "refs/heads"]) else { return vec![] };
    let heads: HashSet<&str> = text.lines().collect();
    mine.iter().filter(|c| !heads.contains(c.branch.as_str())).map(|c| c.id).collect()
}

fn fingerprint(repo: &Repo, main: &str) -> String {
    let status = git::status(&repo.root).unwrap_or_default();
    let stamps = status.split('\0').filter(|e| e.len() > 3).map(|e| {
        let meta = e.get(3..).and_then(|f| fs::metadata(repo.root.join(f)).ok());
        meta.map_or("-".into(), |m| format!("{}:{}", m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).unwrap_or_default().as_nanos(), m.len()))
    });
    let parts: Vec<String> = [repo.branch.clone(), repo.head.clone().unwrap_or_default(), main.into(), status.clone()].into_iter().chain(stamps).collect();
    sha256(parts.join("\n"))
}

#[derive(Default)]
pub struct Extra {
    pub event: &'static str,
    pub session: Option<String>,
    pub tool: Option<String>,
    /// 要告訴伺服器的其他事，欄位名稱同 web/lib/service.ts 的 SyncBody
    pub news: Map<String, Value>,
    pub scan: bool,
    /// 就算檔案沒變也重新比對
    pub force: bool,
    /// 沒有變化、剛剛也同步過，就不用再連伺服器
    pub lazy: bool,
    /// 毫秒，0 是 5 秒
    pub timeout: u64,
}
impl Extra {
    pub fn new(event: &'static str) -> Self {
        Extra { event, ..Default::default() }
    }
    pub fn watch(ms: u64) -> Self {
        Extra { event: "watch", timeout: ms, ..Default::default() }
    }
    pub fn with(mut self, key: &str, value: impl Serialize) -> Self {
        self.news.insert(key.into(), serde_json::to_value(value).unwrap_or_default());
        self
    }
    pub fn scan(mut self) -> Self {
        self.scan = true;
        self
    }
    pub fn force(mut self) -> Self {
        self.scan = true;
        self.force = true;
        self
    }
}

/// 跟協作牆同步一次。連不上會回傳錯誤，由呼叫的人決定（一律不擋使用者）。沒有新鮮事、不用連時是 None。
pub fn sync(repo: &Repo, config: &Config, extra: Extra) -> Res<Option<Answer>> {
    let login = read_login(&config.server).ok_or(Fail { message: "這台電腦還沒連到協作牆".into(), status: 401 })?;
    let state = space(&repo.root);
    let quiet = extra.news.is_empty();
    let mut body = extra.news;
    let mut put = |key: &str, value: Value| body.insert(key.into(), value);
    put("event", extra.event.into());
    put("repo", config.repo.clone().into());
    put("workspace", workspace_id(&repo.root).into());
    put("branch", repo.branch.clone().into());
    if let Some(session) = extra.session {
        put("session", session.into());
    }
    if let Some(tool) = extra.tool {
        put("tool", tool.into());
    }
    let rebasing = repo.branch == "HEAD" && ["rebase-merge", "rebase-apply"].iter().any(|d| repo.git_dir.join(d).is_dir());
    let main = if extra.scan && !rebasing { main_ref(&repo.root, config.base.as_deref()) } else { None };
    let mut print = None;
    let mut dropped = vec![];
    if let Some(main) = &main {
        let claims: Vec<Claim> = state.read("claims").unwrap_or_default();
        dropped = find_dropped(repo, &claims);
        let now = fingerprint(repo, &main.sha);
        if extra.force || Some(&now) != state.text("scanned").as_ref() {
            put("scan", pending_work(repo, &main.sha));
            put("merged", json!(find_merged(&repo.root, &claims, &main.sha)));
            print = Some(now);
        }
        put("dropped", json!(dropped));
    }
    if extra.lazy && print.is_none() && quiet && dropped.is_empty() && state.age("synced") < 60.0 {
        return Ok(None);
    }
    let answer: Answer = post(&config.server, "sync", &Value::Object(body), Some(&login.token), if extra.timeout == 0 { 5000 } else { extra.timeout })?;
    state.write("claims", &answer.claims);
    state.touch("synced");
    if let Some(print) = print {
        state.write("scanned", &print);
    }
    Ok(Some(answer))
}
