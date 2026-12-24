//! 設定、登入資料和每個工作目錄的暫存狀態。
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// 給使用者看的錯誤。status 是伺服器的回應代碼，0 代表不是伺服器說的。
#[derive(Debug)]
pub struct Fail {
    pub message: String,
    pub status: u16,
}
impl std::fmt::Display for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl From<io::Error> for Fail {
    fn from(e: io::Error) -> Self {
        stop(e.to_string())
    }
}
pub type Res<T> = Result<T, Fail>;
pub fn stop(message: impl Into<String>) -> Fail {
    Fail { message: message.into(), status: 0 }
}

pub fn home() -> PathBuf {
    match std::env::var_os("WALL_HOME") {
        Some(dir) if !dir.is_empty() => dir.into(),
        _ => std::env::home_dir().unwrap_or_default().join(".wall"),
    }
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
pub fn sha256(text: impl AsRef<[u8]>) -> String {
    hex(&Sha256::digest(text.as_ref()))
}
pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0; bytes];
    getrandom::fill(&mut buf).expect("系統沒有提供亂數");
    hex(&buf)
}

pub fn read_json<T: DeserializeOwned>(file: &Path) -> Option<T> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}

/// 先寫到旁邊再換上去，兩個程式同時寫也不會留下半個檔案。
pub fn write_file(file: &Path, data: &[u8], private: bool) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let temp = PathBuf::from(format!("{}.{}.tmp", file.display(), random_hex(4)));
    let mut options = File::options();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let _ = private;
    options.open(&temp)?.write_all(data)?;
    for tries in 0.. {
        match fs::rename(&temp, file) {
            Ok(()) => break,
            // Windows 上別的程式剛好在讀時會失敗，稍等再試。
            Err(_) if tries < 8 => std::thread::sleep(Duration::from_millis(15)),
            Err(err) => {
                let _ = fs::remove_file(&temp);
                return Err(err);
            }
        }
    }
    Ok(())
}
pub fn write_json(file: &Path, data: &impl Serialize, private: bool) -> io::Result<()> {
    write_file(file, format!("{}\n", serde_json::to_string_pretty(data)?).as_bytes(), private)
}

/// check：併回主線前要跑的指令，不寫就自動找
#[derive(Serialize, Deserialize, Clone, PartialEq)]
pub struct Config {
    pub server: String,
    pub repo: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check: Option<String>,
}
pub fn config_file(root: &Path) -> PathBuf {
    root.join(".wall").join("config.json")
}
pub fn read_config(root: &Path) -> Option<Config> {
    let mut config: Config = read_json(&config_file(root))?;
    config.server = config.server.trim_end_matches('/').into();
    (!config.server.is_empty()).then_some(config)
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Login {
    pub token: String,
    pub name: String,
}
fn credentials() -> PathBuf {
    home().join("credentials.json")
}
pub fn read_login(server: &str) -> Option<Login> {
    read_json::<BTreeMap<String, Login>>(&credentials())?.remove(server)
}
/// 只連過一面牆的話，接新的專案時不用再給網址。
pub fn only_server() -> Option<String> {
    let mut all = read_json::<BTreeMap<String, Login>>(&credentials())?.into_keys();
    all.next().filter(|_| all.next().is_none())
}
pub fn save_login(server: &str, login: Option<Login>) -> io::Result<()> {
    let mut all: BTreeMap<String, Login> = read_json(&credentials()).unwrap_or_default();
    match login {
        Some(l) => all.insert(server.into(), l),
        None => all.remove(server),
    };
    write_json(&credentials(), &all, true)
}

pub fn workspace_id(root: &Path) -> String {
    let path = root.to_string_lossy();
    sha256(if cfg!(windows) { path.to_lowercase() } else { path.into_owned() })[..16].into()
}

/// 每個工作目錄自己的暫存狀態，刪掉也沒關係。
pub struct Space {
    pub dir: PathBuf,
}
pub fn space(root: &Path) -> Space {
    Space { dir: home().join("state").join(workspace_id(root)) }
}
impl Space {
    pub fn read<T: DeserializeOwned>(&self, name: &str) -> Option<T> {
        read_json(&self.dir.join(format!("{name}.json")))
    }
    pub fn text(&self, name: &str) -> Option<String> {
        self.read(name)
    }
    pub fn write(&self, name: &str, data: &(impl Serialize + ?Sized)) {
        if let Err(err) = write_json(&self.dir.join(format!("{name}.json")), &data, false) {
            log(&format!("暫存 {name} 寫不進去：{err}"));
        }
    }
    pub fn remove(&self, name: &str) {
        let _ = fs::remove_file(self.dir.join(format!("{name}.json")));
    }
    /// 記下某件事剛發生過
    pub fn touch(&self, name: &str) {
        let _ = fs::create_dir_all(&self.dir);
        if let Ok(f) = File::options().write(true).create(true).truncate(false).open(self.dir.join(name)) {
            let _ = f.set_modified(SystemTime::now());
        }
    }
    /// 距離上次發生過了幾秒
    pub fn age(&self, name: &str) -> f64 {
        let at = fs::metadata(self.dir.join(name)).and_then(|m| m.modified());
        at.map_or(f64::INFINITY, |t| SystemTime::now().duration_since(t).unwrap_or_default().as_secs_f64())
    }
}

/// 出問題時看的紀錄，在 ~/.wall/wall.log。寫不了也不影響使用者的工作。
pub fn log(message: &str) {
    let file = home().join("wall.log");
    let _ = fs::create_dir_all(home());
    if fs::metadata(&file).is_ok_and(|m| m.len() > 1_000_000) {
        let _ = fs::rename(&file, file.with_extension("log.old"));
    }
    if let Ok(mut f) = File::options().append(true).create(true).open(&file) {
        let at = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_secs();
        let _ = writeln!(f, "{} {message}", stamp(at));
    }
}

/// 秒數轉成 UTC 時間文字
fn stamp(secs: u64) -> String {
    let (days, rest) = ((secs / 86400) as i64, secs % 86400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rest / 3600, rest / 60 % 60, rest % 60)
}

#[cfg(test)]
#[test]
fn 時間文字() {
    assert_eq!(stamp(1_798_082_866), "2026-12-24T03:27:46Z");
    assert_eq!(stamp(951_782_400), "2000-02-29T00:00:00Z");
}
