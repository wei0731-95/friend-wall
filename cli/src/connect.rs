//! 把這台電腦接上協作牆，以及小程式自己的安裝和更新。
use crate::git::{self, Opts, Repo, find_repo, line, try_git};
use crate::major::re;
use crate::proc::browse;
use crate::setup;
use crate::state::{Config, Fail, Login, Res, home, log, random_hex, read_config, read_json, only_server, read_login, save_login, sha256, stop, write_json};
use crate::sync::{Answer, Extra, agent, post, sync};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const VERSION: &str = env!("WALL_VERSION");
pub const TARGET: &str = env!("WALL_TARGET");
const EXE: &str = if cfg!(windows) { "wall.exe" } else { "wall" };

// ── 小程式放在哪裡 ──────────────────────────────────────

/// hooks 和 git wall 用的執行檔，固定放在 ~/.wall/bin。
pub fn program() -> PathBuf {
    let place = home().join("bin").join(EXE);
    if place.is_file() { place } else { std::env::current_exe().unwrap_or(place) }
}

fn put(data: &[u8]) -> Res<()> {
    let bin = home().join("bin");
    fs::create_dir_all(&bin)?;
    let (place, fresh) = (bin.join(EXE), bin.join(format!("new-{}-{EXE}", random_hex(4))));
    fs::write(&fresh, data)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&fresh, fs::Permissions::from_mode(0o755))?;
    }
    if cfg!(windows) && place.exists() {
        // Windows 不能蓋掉執行中的程式，但可以改名。
        fs::rename(&place, bin.join(format!("old-{}-{EXE}", random_hex(4))))?;
    }
    fs::rename(&fresh, &place)?;
    Ok(())
}
fn settle() -> Res<()> {
    let me = std::env::current_exe()?;
    let place = home().join("bin").join(EXE);
    let data = fs::read(&me)?;
    if fs::read(&place).is_ok_and(|old| old == data) { Ok(()) } else { put(&data) }
}
/// 清掉更新時留下的舊檔。還在執行的刪不掉，下次再清。
pub fn sweep() {
    for entry in fs::read_dir(home().join("bin")).into_iter().flatten().flatten() {
        let old = entry.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|d| d.as_secs() > 60));
        if entry.file_name() != EXE && old {
            let _ = fs::remove_file(entry.path());
        }
    }
}

// ── 自動更新 ────────────────────────────────────────────

fn tried_file() -> PathBuf {
    home().join("updated.json")
}
/// 最近一天試過的版本和時間
fn tried() -> BTreeMap<String, u64> {
    let mut all: BTreeMap<String, u64> = read_json(&tried_file()).unwrap_or_default();
    all.retain(|_, at| *at + 86_400 > now());
    all
}
/// 網站上有不一樣的版本。每個版本一天最多試一次：下載失敗隔天再試，同時用兩面牆也不會一直來回換。
pub fn outdated(answer: &Answer) -> bool {
    answer.cli.as_ref().is_some_and(|v| v != VERSION && !tried().contains_key(v))
}
#[derive(Deserialize)]
struct Manifest {
    version: String,
    files: BTreeMap<String, String>,
}
fn download(url: &str) -> Res<Vec<u8>> {
    let mut res = agent(120_000).get(url).call().map_err(|e| stop(e.to_string()))?;
    if !res.status().is_success() {
        return Err(stop(format!("{url} 回應 {}", res.status())));
    }
    res.body_mut().with_config().limit(60_000_000).read_to_vec().map_err(|e| stop(e.to_string()))
}
pub fn upgrade(server: &str) -> bool {
    let work = || -> Res<String> {
        let list: Manifest = serde_json::from_slice(&download(&format!("{server}/bin/manifest.json"))?).map_err(|e| stop(e.to_string()))?;
        let mut all = tried();
        all.insert(list.version.clone(), now());
        write_json(&tried_file(), &all, false)?;
        let want = list.files.get(TARGET).ok_or_else(|| stop(format!("沒有 {TARGET} 的版本")))?;
        let mut data = vec![];
        flate2::read::GzDecoder::new(&download(&format!("{server}/bin/wall-{TARGET}.gz"))?[..]).take(200_000_000).read_to_end(&mut data)?;
        if sha256(&data) != *want {
            return Err(stop("下載的檔案不完整"));
        }
        put(&data)?;
        Ok(list.version)
    };
    match work() {
        Ok(version) => {
            log(&format!("已更新到 {version}"));
            true
        }
        Err(err) => {
            log(&format!("沒有更新：{err}"));
            false
        }
    }
}

// ── 連接 ────────────────────────────────────────────────

/// 等使用者在瀏覽器按「連接」。存起來，就算 AI 等不下去，下次也能接著完成。
#[derive(Serialize, Deserialize)]
struct Pending {
    server: String,
    repo: String,
    code: String,
    secret: String,
    until: u64,
}
fn pending_file() -> PathBuf {
    home().join("pending.json")
}
fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}
#[derive(Deserialize)]
struct Polled {
    token: Option<String>,
    #[serde(default)]
    name: String,
}
fn poll(p: &Pending) -> Res<Option<Login>> {
    let got: Polled = post(&p.server, "connect/poll", &json!({ "secret": p.secret }), None, 10_000)?;
    let Some(token) = got.token else { return Ok(None) };
    let login = Login { token, name: got.name };
    save_login(&p.server, Some(login.clone()))?;
    let _ = fs::remove_file(pending_file());
    Ok(Some(login))
}
/// 使用者已經在瀏覽器按好了，只是當時沒有人在等。
pub fn finish(server: &str) -> bool {
    let Some(p) = read_json::<Pending>(&pending_file()).filter(|p| p.server == server && p.until > now()) else { return false };
    poll(&p).is_ok_and(|login| login.is_some())
}

fn ask(server: &str, repo: &str, device: Option<String>) -> Res<Login> {
    let known = read_json::<Pending>(&pending_file()).filter(|p| p.server == server && p.repo == repo && p.until > now() + 30);
    let mut fresh = known.is_none();
    let mut p = match known {
        Some(p) => p,
        None => request(server, repo, &device)?,
    };
    let person = std::io::stdout().is_terminal();
    let limit = Duration::from_secs(if person { 600 } else { 90 });
    let start = Instant::now();
    let mut shown = false;
    loop {
        if !shown {
            let url = format!("{server}/connect?code={}", p.code);
            println!("請在瀏覽器按「連接」，確認頁面上的代碼是 {}。\n沒有自動打開的話，請打開：{url}", p.code);
            browse(&url);
            shown = true;
        }
        match poll(&p) {
            Ok(Some(login)) => return Ok(login),
            Ok(None) => {}
            // 上次留下的已經失效，重新要一個
            Err(err) if err.status == 410 && !fresh => {
                p = request(server, repo, &device)?;
                (fresh, shown) = (true, false);
                continue;
            }
            Err(err) if err.status > 0 => {
                let _ = fs::remove_file(pending_file());
                return Err(err);
            }
            Err(_) => {} // 網路斷一下，繼續等
        }
        if start.elapsed() > limit {
            return Err(stop("還沒有人在瀏覽器按「連接」。按好之後，再執行一次同樣的指令就會接著完成。"));
        }
        std::thread::sleep(Duration::from_millis(if start.elapsed().as_secs() < 5 { 400 } else { 2000 }));
    }
}
fn request(server: &str, repo: &str, device: &Option<String>) -> Res<Pending> {
    #[derive(Deserialize)]
    struct Made {
        code: String,
        secret: String,
    }
    let device = device.clone().unwrap_or_else(|| gethostname::gethostname().to_string_lossy().trim_end_matches(".local").into());
    let made: Made = post(server, "connect", &json!({ "device": device, "repo": repo }), None, 20_000).map_err(|e| {
        if e.status > 0 { e } else { stop(format!("連不上 {server}：{e}。如果是 AI 在沙盒裡執行，請允許它連網路，在沙盒外再執行一次。")) }
    })?;
    let p = Pending { server: server.into(), repo: repo.into(), code: made.code, secret: made.secret, until: now() + 600 };
    write_json(&pending_file(), &p, true)?;
    Ok(p)
}

re!(ORIGIN, r"^(https?)://([^/?#\s@]+)");
re!(REPO, r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$");
fn origin(text: &str) -> Res<String> {
    let bad = || stop(format!("這不是協作牆的網址：{text}"));
    let m = ORIGIN.captures(text).ok_or_else(bad)?;
    let host = m[2].to_lowercase();
    let local = ["localhost", "127.0.0.1", "[::1]"].iter().any(|h| host == *h || host.starts_with(&format!("{h}:")));
    if &m[1] == "http" && !local {
        return Err(stop("協作牆的網址要用 https 開頭。"));
    }
    Ok(format!("{}://{host}", &m[1]))
}

const NO_GIT: &str = "這台電腦還沒有 Git，先裝好再執行一次同樣的指令：
  Windows：winget install --id Git.Git -e
  Mac：xcode-select --install
裝好後要重新打開終端機或 AI 工具。";
const NO_PROJECT: &str = "這個資料夾還不是放在 GitHub 上的專案。

- 已經有專案：到那個專案的資料夾，再執行一次同樣的指令。
- 全新的專案：先請 AI 做這幾件事，再執行一次同樣的指令：
  1. git init -b main
  2. 在 GitHub 建立一個 Private 的專案（有 gh 的話：gh repo create --private --source . --remote origin；沒有就請使用者打開 https://github.com/new 建立，再執行 git remote add origin 網址）";

pub fn connect(server: Option<&str>, want: Option<&str>, device: Option<String>) -> Res<()> {
    if !git::installed() {
        return Err(stop(NO_GIT));
    }
    if let Some(bad) = want.filter(|w| !REPO.is_match(w)) {
        return Err(stop(format!("專案名稱要像 wei/app，不是 {bad}")));
    }
    let here = find_repo(&std::env::current_dir()?);
    let old = here.as_ref().and_then(|r| read_config(&r.root));
    let server = match (server, &old) {
        (Some(s), _) => origin(s)?,
        (None, Some(config)) => config.server.clone(),
        _ => only_server().ok_or_else(|| stop("用法：wall connect <協作牆網址>"))?,
    };
    if let Some(config) = old.as_ref().filter(|c| c.server != server) {
        return Err(stop(format!("這個專案已經連到 {}，跟你輸入的網址不同。", config.server)));
    }
    let name = match (&here, &old) {
        (_, Some(config)) => config.repo.clone(),
        (Some(repo), None) => setup::github_name(&repo.root).ok_or_else(|| stop(NO_PROJECT))?,
        (None, None) => want.ok_or_else(|| stop(NO_PROJECT))?.into(),
    };
    if let Some(want) = want.filter(|w| !w.eq_ignore_ascii_case(&name)) {
        return Err(stop(format!("這個資料夾是 {name}，不是 {want}。請到 {want} 的資料夾，或一個空的資料夾，再執行一次。")));
    }
    settle()?;

    #[derive(Deserialize)]
    struct Me {
        name: String,
        email: String,
    }
    let whoami = |login: &Login| post::<Me>(&server, "me", &json!({}), Some(&login.token), 15_000);
    let me = match read_login(&server).map(|l| whoami(&l)) {
        Some(Ok(me)) => me,
        Some(Err(Fail { status: 0 | 500.., message })) => return Err(stop(format!("連不上 {server}：{message}"))),
        _ => whoami(&ask(&server, &name, device)?)?,
    };
    println!("✓ 已連接，你是 {}。", me.name);

    let cloned = here.is_none();
    let repo = match here {
        Some(repo) => repo,
        None => clone(&name)?,
    };
    let root = repo.root.as_path();
    // 沒設定過 Git 的人 commit 會失敗。只設定這個專案，用 GitHub 的匿名信箱。
    if line(root, &["config", "user.email"]).is_none() {
        git::git(root, &["config", "user.name", &me.name]);
        git::git(root, &["config", "user.email", &me.email]);
    }
    let config = match read_config(root) {
        Some(config) => config,
        None => {
            let busy = setup::touched(root);
            let config = setup::init(&repo, &server, &name)?;
            println!("✓ {}", setup::share(&repo, &config, busy));
            config
        }
    };
    setup::tend(&repo);
    let now = find_repo(root).unwrap_or(repo);
    sync(&now, &config, Extra::watch(15_000).force())?;
    can_push(&now, &config);
    println!("\n完成！接下來：");
    if cloned {
        println!("  1. 用 Claude Code 或 Codex 打開這個資料夾：{}", now.root.display());
    } else {
        println!("  1. 在 Claude Code 或 Codex 重新開一個對話。");
    }
    println!("  2. Claude Code 第一次會問要不要信任這個資料夾，按信任。\n     Codex 要輸入 /hooks，信任協作牆的 hooks，沒按的話不會生效。\n之後照平常跟 AI 說要做什麼就好。");
    Ok(())
}

fn clone(name: &str) -> Res<Repo> {
    let folder = std::env::current_dir()?.join(name.rsplit('/').next().unwrap_or(name));
    if let Some(repo) = find_repo(&folder).filter(|r| setup::github_name(&r.root).is_some_and(|n| n.eq_ignore_ascii_case(name))) {
        return Ok(repo);
    }
    if folder.exists() {
        return Err(stop(format!("已經有一個 {} 資料夾，但它不是 {name}。請換一個地方再執行一次。", folder.display())));
    }
    println!("… 下載專案 {name}（第一次可能會請你登入 GitHub）");
    let from = format!("{}{name}.git", std::env::var("WALL_GIT_BASE").unwrap_or("https://github.com/".into()));
    let done = try_git(Path::new("."), &["clone", "--quiet", &from, &folder.to_string_lossy()], Opts { secs: 900, ask: true, ..Default::default() });
    if !done.ok {
        return Err(stop(format!("專案沒有下載成功：{}\n{}", done.err.lines().last().unwrap_or("不知道原因"), no_access(name))));
    }
    println!("✓ 已下載到 {}", folder.display());
    find_repo(&folder).ok_or_else(|| stop("下載的專案打不開。"))
}

fn no_access(name: &str) -> String {
    format!("請確認兩件事，然後再執行一次同樣的指令：
  1. 你有這個專案的權限：請專案擁有者到 https://github.com/{name}/settings/access 邀請你，再到信箱接受邀請。
  2. 這台電腦登入過 GitHub：最簡單是裝 GitHub Desktop（https://desktop.github.com）登入一次；有 gh 的話執行 gh auth login。")
}
/// 現在就確認推得上去，免得做完要併回主線時才發現沒有權限。
fn can_push(repo: &Repo, config: &Config) {
    if repo.head.is_none() {
        return;
    }
    let done = try_git(&repo.root, &["push", "--dry-run", "--quiet", "origin", "HEAD:refs/heads/wall/check"], Opts { secs: 120, env: &[("WALL_PUSH", "1")], ask: true, ..Default::default() });
    if !done.ok {
        println!("\n⚠ 這台電腦還不能把修改推上 GitHub，之後會沒辦法併回主線。\n{}", no_access(&config.repo));
    }
}

/// 使用者看得懂的版本資訊
pub fn about() -> Value {
    json!({ "version": VERSION, "target": TARGET })
}
