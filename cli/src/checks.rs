//! 併回主線前要跑的檢查：測試優先，沒有測試就 build。
use crate::proc;
use crate::state::read_json;
use serde_json::Value;
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

pub struct Check {
    pub command: String,
    /// 相對於專案根目錄
    pub cwd: String,
}

fn has(dir: &Path, names: &[&str]) -> bool {
    names.iter().any(|n| dir.join(n).exists())
}
fn files(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

pub fn package_manager(dir: &Path) -> &'static str {
    if has(dir, &["pnpm-lock.yaml"]) {
        "pnpm"
    } else if has(dir, &["yarn.lock"]) {
        "yarn"
    } else if has(dir, &["bun.lock", "bun.lockb"]) {
        "bun"
    } else {
        "npm"
    }
}

fn checks_in(root: &Path, cwd: &str) -> Vec<Check> {
    let dir = root.join(cwd);
    let mut out = vec![];
    let mut add = |command: String| out.push(Check { command, cwd: cwd.into() });
    if has(&dir, &["Cargo.toml"]) {
        add("cargo test".into());
    }
    let scripts = read_json::<Value>(&dir.join("package.json")).map(|p| p["scripts"].clone()).unwrap_or_default();
    // npm init 預設的 test 只會印錯誤，不算有測試。
    if scripts["test"].as_str().is_some_and(|t| !t.is_empty() && !t.contains("no test specified")) {
        add(format!("{} run test", package_manager(&dir)));
    } else if scripts["build"].as_str().is_some_and(|t| !t.is_empty()) {
        add(format!("{} run build", package_manager(&dir)));
    }
    if has(&dir, &["pyproject.toml", "requirements.txt", "pytest.ini", "conftest.py", "setup.py", "Pipfile"]) {
        let venv = [".venv/Scripts/python.exe", "venv/Scripts/python.exe", ".venv/bin/python", "venv/bin/python"].into_iter().find(|p| has(&dir, &[p]));
        let python = match venv {
            Some(p) => format!("\"{}\"", dir.join(p).display()),
            None if has(&dir, &["uv.lock"]) => "uv run python".into(),
            None => if cfg!(windows) { "python".into() } else { "python3".into() },
        };
        let mentions = ["pyproject.toml", "requirements.txt", "requirements-dev.txt"].iter().any(|f| fs::read_to_string(dir.join(f)).is_ok_and(|t| t.contains("pytest")));
        let pytest = mentions || has(&dir, &["pytest.ini", "conftest.py", "tests/conftest.py"]);
        let is_test = |f: &String| f.starts_with("test_") && f.ends_with(".py");
        let folder = has(&dir, &["tests"]);
        let tests = files(&dir).iter().any(is_test) || folder && files(&dir.join("tests")).iter().any(|f| is_test(f) || f.ends_with("_test.py"));
        if tests && pytest {
            add(format!("{python} -m pytest -q"));
        } else if tests {
            add(format!("{python} -m unittest discover -s {}", if folder { "tests -t ." } else { "." }));
        }
    }
    out
}

/// .wall/config.json 的 check 可以自己指定。
pub fn find_checks(root: &Path, custom: Option<&str>) -> Vec<Check> {
    if let Some(command) = custom.filter(|c| !c.is_empty()) {
        return vec![Check { command: command.into(), cwd: String::new() }];
    }
    let top = checks_in(root, "");
    if !top.is_empty() {
        return top;
    }
    // 前後端分資料夾的專案，往下找一層
    let skip = ["node_modules", "target", "dist", "venv"];
    files(root).iter().filter(|d| !d.starts_with('.') && !skip.contains(&d.as_str()) && root.join(d).is_dir()).flat_map(|d| checks_in(root, d)).collect()
}

const TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// 在專案裡執行一個指令，輸出寫到檔案。
pub fn run_command(root: &Path, check: &Check, log_file: &Path) -> bool {
    let _ = fs::create_dir_all(log_file.parent().unwrap_or(root));
    let Ok(mut log) = File::options().append(true).create(true).open(log_file) else { return false };
    let _ = writeln!(log, "$ {}", check.command);
    let (Ok(out), Ok(err)) = (log.try_clone(), log.try_clone()) else { return false };
    // CI=1 讓 vitest、jest 跑完就結束，不會停在監看模式。
    let mut cmd = proc::shell(&check.command);
    cmd.current_dir(root.join(&check.cwd)).env("CI", "1").stdin(Stdio::null()).stdout(out).stderr(err);
    for name in ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_PREFIX"] {
        cmd.env_remove(name);
    }
    let mut child = match proc::quiet(&mut cmd).spawn() {
        Ok(child) => child,
        Err(err) => {
            let _ = writeln!(log, "{err}");
            return false;
        }
    };
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if start.elapsed() < TIMEOUT => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = writeln!(log, "\n超過 15 分鐘，已停止。");
                proc::kill_tree(&mut child);
                break child.wait().ok().filter(|_| false);
            }
        }
    };
    let _ = writeln!(log, "\n結束代碼 {}", status.and_then(|s| s.code()).map_or("無".into(), |c| c.to_string()));
    status.is_some_and(|s| s.success())
}
