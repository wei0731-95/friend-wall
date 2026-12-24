//! 所有 Git 指令都從這裡執行。
use crate::proc::{self, Out};
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::Duration;

#[derive(Default)]
pub struct Opts<'a> {
    pub secs: u64,
    pub env: &'a [(&'a str, &'a str)],
    pub input: &'a [u8],
    /// 使用者就在旁邊，可以跳出 GitHub 登入視窗
    pub ask: bool,
}

fn exec(cwd: &Path, args: &[impl AsRef<OsStr>], o: Opts) -> Out {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd).args(["-c", "core.quotepath=off"]).args(args);
    // git 執行別名或 pre-push 時會留下這些變數，帶著走會讓其他 git 指令看錯地方。
    for name in ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"] {
        cmd.env_remove(name);
    }
    cmd.env("GIT_OPTIONAL_LOCKS", "0").env("GIT_TERMINAL_PROMPT", "0");
    if !o.ask {
        // 背景抓取時絕不能跳出登入視窗或卡在等密碼。
        cmd.env("GCM_INTERACTIVE", "never");
    }
    if std::env::var_os("GIT_SSH_COMMAND").is_none() {
        cmd.env("GIT_SSH_COMMAND", "ssh -oBatchMode=yes");
    }
    cmd.envs(o.env.iter().copied());
    proc::run(&mut cmd, o.input, Duration::from_secs(if o.secs == 0 { 60 } else { o.secs }))
}

/// 要告訴使用者為什麼失敗時用這個。
pub fn try_git(cwd: &Path, args: &[impl AsRef<OsStr>], o: Opts) -> Out {
    exec(cwd, args, o)
}
/// 執行 git；失敗回傳 None，由呼叫的人決定怎麼辦。
pub fn git(cwd: &Path, args: &[impl AsRef<OsStr>]) -> Option<String> {
    let out = exec(cwd, args, Opts { secs: 15, ..Default::default() });
    out.ok.then(|| out.text())
}
pub fn line(cwd: &Path, args: &[impl AsRef<OsStr>]) -> Option<String> {
    git(cwd, args).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}
pub fn installed() -> bool {
    exec(Path::new("."), &["--version"], Opts::default()).ok
}

fn list(out: Option<String>) -> Vec<String> {
    out.unwrap_or_default().split('\0').filter(|s| !s.is_empty()).map(Into::into).collect()
}

#[derive(Clone)]
pub struct Repo {
    pub root: PathBuf,
    pub git_dir: PathBuf,
    /// 不在任何分支上時是 HEAD
    pub branch: String,
    pub head: Option<String>,
}

pub fn find_repo(cwd: &Path) -> Option<Repo> {
    // 一次問完。Windows 上每多叫一次 git 就多等幾十毫秒。
    let out = exec(cwd, &["rev-parse", "--show-toplevel", "--absolute-git-dir", "HEAD", "--symbolic-full-name", "HEAD"], Opts { secs: 15, ..Default::default() });
    let text = out.text();
    let mut lines = text.lines();
    let (root, git_dir) = (lines.next()?.trim(), lines.next()?.trim());
    if root.is_empty() || git_dir.is_empty() {
        return None;
    }
    let (head, branch) = if out.ok {
        (lines.next().map(Into::into), lines.next().and_then(|r| r.strip_prefix("refs/heads/")).map(Into::into))
    } else {
        (None, line(cwd, &["symbolic-ref", "--short", "-q", "HEAD"])) // 還沒有任何 commit
    };
    Some(Repo { root: dunce::canonicalize(root).ok()?, git_dir: git_dir.into(), branch: branch.unwrap_or_else(|| "HEAD".into()), head })
}

#[derive(Clone, PartialEq)]
pub struct Main {
    pub name: String,
    pub sha: String,
}
impl Main {
    pub fn remote(&self) -> bool {
        self.name.starts_with("refs/remotes/")
    }
    /// 不含前綴的分支名稱
    pub fn short(&self, base: Option<&str>) -> String {
        let name = self.name.trim_start_matches("refs/remotes/origin/").trim_start_matches("refs/heads/");
        if name == "HEAD" { base.unwrap_or("main").into() } else { name.into() }
    }
}

/// 主線目前在哪：優先用 GitHub 上的版本，沒有遠端才用本機分支。
pub fn main_ref(root: &Path, base: Option<&str>) -> Option<Main> {
    let names: Vec<String> = match base {
        Some(b) => vec![format!("refs/remotes/origin/{b}"), format!("refs/heads/{b}")],
        None => ["remotes/origin/HEAD", "remotes/origin/main", "remotes/origin/master", "heads/main", "heads/master"].map(|n| format!("refs/{n}")).into(),
    };
    let mut args = vec!["for-each-ref".to_string(), "--format=%(refname) %(objectname)".into()];
    args.extend(names.iter().cloned());
    let out = git(root, &args)?;
    let found: HashMap<&str, &str> = out.lines().filter_map(|l| l.split_once(' ')).collect();
    names.into_iter().find_map(|name| found.get(name.as_str()).map(|sha| Main { sha: sha.to_string(), name: name.clone() }))
}

pub fn merge_base(root: &Path, a: &str, b: &str) -> Option<String> {
    if a == b { Some(a.into()) } else { line(root, &["merge-base", a, b]) }
}
pub fn is_ancestor(root: &Path, a: &str, b: &str) -> bool {
    a == b || git(root, &["merge-base", "--is-ancestor", a, b]).is_some()
}
pub fn has_commit(root: &Path, sha: &str) -> bool {
    git(root, &["cat-file", "-e", &format!("{sha}^{{commit}}")]).is_some()
}
pub fn head(root: &Path) -> String {
    line(root, &["rev-parse", "HEAD"]).unwrap_or_default()
}

pub fn fetch_main(root: &Path, base: Option<&str>, secs: u64) -> bool {
    let mut args = vec!["fetch", "--quiet", "--no-tags", "origin"];
    args.extend(base);
    exec(root, &args, Opts { secs, ..Default::default() }).ok
}

/// 跟某個版本相比，工作目錄裡有哪些檔案不同（含還沒 git add 的新檔）。
pub fn changed_files(root: &Path, since: &str) -> Vec<String> {
    let mut files = list(git(root, &["diff", "--name-only", "--no-renames", "--ignore-submodules", "-z", since]));
    files.extend(list(git(root, &["ls-files", "--others", "--exclude-standard", "-z"])));
    let mut seen = HashSet::new();
    files.retain(|f| seen.insert(f.clone()));
    files
}

/// 工作目錄的狀態摘要，用來判斷上次掃描後有沒有變。
pub fn status(root: &Path) -> Option<String> {
    git(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules"])
}
pub struct Dirty {
    pub file: String,
    pub untracked: bool,
}
pub fn dirty(root: &Path) -> Vec<Dirty> {
    let text = status(root).unwrap_or_default();
    text.split('\0').filter(|e| e.len() > 3 && e.as_bytes()[2] == b' ').map(|e| Dirty { file: e[3..].into(), untracked: e.starts_with("??") }).collect()
}

pub fn ignored(root: &Path, files: &[String]) -> HashSet<String> {
    let out = exec(root, &["check-ignore", "-z", "--stdin"], Opts { secs: 10, input: files.join("\0").as_bytes(), ..Default::default() });
    list(Some(out.text())).into_iter().collect()
}

/// 一次讀很多個版本的檔案內容，不存在就是 None。
pub fn read_blobs(root: &Path, specs: &[(&str, &str)]) -> Vec<Option<String>> {
    if specs.is_empty() {
        return vec![];
    }
    let input: String = specs.iter().map(|(version, file)| format!("{version}:{file}\n")).collect();
    let out = exec(root, &["cat-file", "--batch"], Opts { secs: 15, input: input.as_bytes(), ..Default::default() });
    if !out.ok {
        return vec![None; specs.len()];
    }
    let data = out.out;
    let mut at = 0;
    specs
        .iter()
        .map(|_| {
            let end = at + data[at.min(data.len())..].iter().position(|b| *b == b'\n')?;
            let header = String::from_utf8_lossy(&data[at..end]).into_owned();
            at = end + 1;
            let mut words = header.rsplitn(3, ' ');
            let size: usize = words.next()?.parse().ok()?;
            let kind = words.next()?.to_string();
            let body = data.get(at..at + size)?;
            at += size + 1;
            (kind == "blob").then(|| String::from_utf8_lossy(body).into_owned())
        })
        .collect()
}

/// 絕對路徑，並去掉 . 和 ..
pub fn resolve(cwd: &Path, file: &str) -> PathBuf {
    // Git Bash 的寫法 /c/Users/… 換成 C:/Users/…
    let bytes = file.as_bytes();
    let file = if cfg!(windows) && bytes.len() > 2 && bytes[0] == b'/' && bytes[2] == b'/' && bytes[1].is_ascii_alphabetic() {
        format!("{}:{}", bytes[1] as char, &file[2..])
    } else {
        file.into()
    };
    let mut out = PathBuf::new();
    for part in cwd.join(file).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// 轉成相對於專案的路徑（一律用 /）；不在專案裡就回傳 None。
pub fn relative_to(root: &Path, full: &Path) -> Option<String> {
    // Windows 路徑大小寫和短檔名可能不同，先轉成磁碟上真正的名稱。檔案還不存在就從上層資料夾轉。
    let (dir, real) = full.ancestors().find_map(|dir| dunce::canonicalize(dir).ok().map(|real| (dir, real)))?;
    let rest = full.strip_prefix(dir).ok()?;
    let real = if rest.as_os_str().is_empty() { real } else { real.join(rest) };
    let relative = real.strip_prefix(root).ok()?.to_string_lossy().replace('\\', "/");
    (!relative.is_empty()).then_some(relative)
}

/// 正在合併、rebase、cherry-pick 到一半，這時不能動它。
pub fn midway(repo: &Repo) -> bool {
    ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "index.lock"].iter().any(|f| repo.git_dir.join(f).exists())
}
