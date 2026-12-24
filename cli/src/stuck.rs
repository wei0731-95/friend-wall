//! 記錄 AI 執行的指令，同一個連續失敗三次就算卡住。
use crate::major::re;
use crate::state::space;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::LazyLock;

const LIMIT: u32 = 3;
#[derive(Serialize, Deserialize, Default, PartialEq, Clone)]
struct Runs {
    session: String,
    pending: BTreeMap<String, String>,
    fails: BTreeMap<String, u32>,
}
#[derive(Serialize, Deserialize)]
struct Stuck {
    session: String,
    command: String,
}

re!(CD, r"^cd [^&;|]+(&&|;) ?");
re!(PIPES, r"(?i)\s*(2>&1|\|\s*(tail|head|Select-Object)\b[^|&;]*)");
re!(ASSIGN, r"^[A-Za-z0-9_]+=");
re!(PLAIN, r"^[A-Za-z0-9_./:@\\-]{1,40}$");
re!(PRIVATE, r"(?i)://|token|secret|passw|key");
re!(RUNNER, r"\b(npm|pnpm|yarn|bun|npx|node|deno|pytest|python3?|uv|cargo|vitest|jest|tsc|eslint|make|go)\b");
re!(FAILED, r"(?m)\b[1-9]\d* (failed|failing)\b|test result: FAILED|npm (ERR!|error)|^FAILED |^(# |ℹ )fail [1-9]|error\[E\d+\]|could not compile|error TS\d+|Traceback \(most recent call last\)");

/// 去掉每次可能不同、但不影響意思的部分，才認得出是同一個指令。
pub fn same_command(command: &str) -> String {
    let flat = command.split_whitespace().collect::<Vec<_>>().join(" ");
    PIPES.replace_all(&CD.replace(&flat, ""), "").trim().into()
}

/// 會貼在卡片上，所以只留指令名稱，拿掉可能是密碼、網址的部分。
pub fn command_label(command: &str) -> String {
    let mut words: Vec<&str> = vec![];
    let command = same_command(command);
    for word in command.split(' ') {
        if words.is_empty() && ASSIGN.is_match(word) {
            continue;
        }
        if words.len() == 6 || !PLAIN.is_match(word) || PRIVATE.is_match(word) {
            break;
        }
        words.push(word);
    }
    if words.is_empty() { "某個指令".into() } else { words.join(" ") }
}

/// 接了 | tail 之後指令一定算成功，所以測試和 build 也看輸出內容。
pub fn looks_failed(command: &str, output: &Value) -> bool {
    let text = match output {
        Value::String(s) => s.clone(),
        o => [&o["stdout"], &o["stderr"]].iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join("\n"),
    };
    RUNNER.is_match(command) && FAILED.is_match(&text)
}

#[derive(Default)]
pub struct Step<'a> {
    pub id: Option<&'a str>,
    pub started: Option<&'a str>,
    /// 執行完的指令，和有沒有成功
    pub done: Option<(&'a str, bool)>,
    /// 這一輪或這個動作結束了，還沒回報完成的都算失敗
    pub over: bool,
}
#[derive(Default)]
pub struct Verdict {
    /// 剛好連續失敗滿三次的指令
    pub stuck: Option<String>,
    /// 剛修好的指令
    pub fixed: Option<String>,
}

pub fn track(root: &Path, session: &str, step: Step) -> Verdict {
    let state = space(root);
    let old: Runs = state.read("runs").filter(|r: &Runs| r.session == session).unwrap_or_else(|| Runs { session: session.into(), ..Default::default() });
    let mut runs = old.clone();
    let mut out = Verdict::default();
    let mut failed = vec![];
    // Codex 的指令失敗時不會通知，只會少一個「執行完」的事件。下一個動作開始時還沒完的，就是失敗了。
    if step.started.is_some() || step.over {
        runs.pending.retain(|id, command| {
            let keep = Some(id.as_str()) == step.id;
            if !keep {
                failed.push(command.clone());
            }
            keep
        });
    }
    if let (Some(command), Some(id)) = (step.started, step.id) {
        runs.pending.insert(id.into(), same_command(command));
    }
    if let Some((command, ok)) = step.done {
        let command = same_command(command);
        if let Some(id) = step.id {
            runs.pending.remove(id);
        }
        if ok {
            runs.fails.remove(&command);
            if state.read::<Stuck>("stuck").is_some_and(|s| s.command == command) {
                state.remove("stuck");
                out.fixed = Some(command_label(&command));
            } else if state.text("was-stuck").as_ref() == Some(&command) {
                out.fixed = Some(command_label(&command));
            }
            if out.fixed.is_some() {
                state.remove("was-stuck");
            }
        } else {
            failed.push(command);
        }
    }
    for command in failed {
        let count = runs.fails.entry(command.clone()).or_default();
        *count += 1;
        if *count >= LIMIT {
            runs.fails.remove(&command);
            out.stuck = Some(command_label(&command));
            state.write("stuck", &Stuck { session: session.into(), command });
        }
    }
    if runs != old {
        state.write("runs", &runs);
    }
    out
}

/// 卡住之後先停手，直到使用者再說話。
pub fn is_stuck(root: &Path, session: &str) -> bool {
    space(root).read::<Stuck>("stuck").is_some_and(|s| s.session == session)
}
pub fn let_go(root: &Path) {
    let state = space(root);
    if let Some(old) = state.read::<Stuck>("stuck") {
        state.write("was-stuck", &old.command);
        state.remove("stuck");
    }
}
