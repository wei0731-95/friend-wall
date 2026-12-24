mod checks;
mod connect;
mod diff;
mod edits;
mod git;
mod hook;
mod major;
mod merge;
mod parse;
mod proc;
mod setup;
mod state;
mod stuck;
mod sync;
#[cfg(test)]
mod tests;
mod undo;
mod update;
mod watch;

use crate::hook::{Action, leave_note};
use crate::state::{Res, log, read_config, read_login, stop};
use crate::sync::{Extra, sync};
use std::io::{IsTerminal, Read};
use std::path::Path;

const HELP: &str = "協作牆小程式

  git wall merge         把這個資料夾的修改併回主線（自動存檔、檢查、合併、推上 GitHub）
  git wall undo 編號     還原已經併回主線的任務，不寫編號就是你最近的一個
  git wall status        檢查設定，並馬上同步一次
  git wall connect       把這台電腦接上協作牆
  git wall init          重新產生專案裡的設定檔
  git wall allow-stale   先不合併主線，直接在舊版本上改（可能會衝突）
  git wall leave         這台電腦停止使用協作牆

給 AI 用的：
  git wall start \"任務名稱\" --files 檔案1,檔案2
  git wall done \"改了什麼、怎麼試\"
  git wall help \"問題\" --option \"做法一\" --option \"做法二\"
  git wall card 編號 \"說明\" --reason \"原因\"
  git wall plan \"改成什麼\" --reason \"原因\"";

fn main() {
    let args: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    match run(&args.iter().map(String::as_str).collect::<Vec<_>>()) {
        Ok(true) => {}
        Ok(false) => std::process::exit(1),
        Err(err) => {
            eprintln!("{err}");
            std::process::exit(1);
        }
    }
}

fn run(args: &[&str]) -> Res<bool> {
    let (command, rest) = args.split_first().map_or(("", &[][..]), |(c, r)| (*c, r));
    match command {
        "hook" => hook::hook(rest.first().unwrap_or(&"claude")),
        "watch" => watch::watch(Path::new(rest.first().ok_or_else(|| stop("缺少資料夾"))?)),
        "pre-push" => return pre_push(),
        "connect" => {
            let option = |name: &str| rest.iter().position(|a| *a == name).and_then(|i| rest.get(i + 1)).copied();
            let server = rest.first().filter(|a| !a.starts_with("--")).copied();
            connect::connect(server, option("--repo"), option("--name").map(Into::into))?;
        }
        "merge" if by_person(rest) => return merge_now(),
        "start" | "card" | "plan" | "merge" | "done" => note(command, rest)?,
        "undo" => {
            note(command, rest)?;
            if by_person(rest) {
                watch::hurry(&setup::need_repo()?.root);
            }
        }
        "help" if !rest.is_empty() => note(command, rest)?,
        "init" => {
            let repo = setup::need_repo()?;
            let config = setup::need_config(&repo)?;
            setup::init(&repo, &config.server, &config.repo)?;
            setup::tend(&repo);
            println!("設定檔已更新，下次併回主線時會一起上 GitHub。");
        }
        "status" => return setup::status(),
        "allow-stale" => setup::allow_stale()?,
        "leave" => setup::leave()?,
        "version" | "--version" => println!("{}", connect::about()),
        _ => {
            println!("{HELP}");
            return Ok(["", "help", "--help", "-h"].contains(&command));
        }
    }
    Ok(true)
}

/// 使用者自己在終端機執行就馬上做；AI 執行的話，等它這一輪結束才做。
fn by_person(rest: &[&str]) -> bool {
    let ai = ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_CI", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED"].iter().any(|v| std::env::var_os(v).is_some());
    rest.contains(&"--now") || !ai && std::io::stdout().is_terminal()
}

fn merge_now() -> Res<bool> {
    let repo = setup::need_repo()?;
    setup::need_config(&repo)?;
    let done = merge::merge_and_report(&repo.root, &|note| println!("… {note}"));
    if done.state != "merged" {
        return Err(stop(format!("✗ 沒有併回主線：{}", done.help.into_iter().chain([done.note]).collect::<Vec<_>>().join("。"))));
    }
    println!("{}", if done.nothing { "沒有要併的修改。".into() } else { format!("✓ 已併回主線。{}", done.note) });
    Ok(true)
}

/// AI 留話。沙盒裡不能連網路、也不一定能執行 git，所以自己往上找專案、只寫一個檔案。
fn note(command: &str, args: &[&str]) -> Res<()> {
    let cwd = std::env::current_dir()?;
    let root = cwd.ancestors().find(|d| state::config_file(d).is_file()).ok_or_else(|| stop("這個專案沒有接協作牆，先略過即可。"))?;
    let mut a = Action { r#do: command.into(), ..Default::default() };
    let mut words: Vec<&str> = vec![];
    let number = |s: &str| s.trim_start_matches('#').parse::<i64>().ok();
    let mut list = args.iter();
    while let Some(arg) = list.next() {
        let mut next = || list.next().copied().unwrap_or_default();
        match *arg {
            "--files" => a.files.extend(next().split(',').map(|f| f.trim().to_string()).filter(|f| !f.is_empty())),
            "--option" => a.options.push(next().into()),
            "--reason" => a.reason = next().into(),
            "--urgent" => a.urgent = true,
            "--todo" => a.todo = number(next()),
            "--now" => {}
            "--back" => a.urgent = true,
            word if ["card", "undo"].contains(&command) && a.id.is_none() && number(word).is_some() => a.id = number(word),
            word => words.push(word),
        }
    }
    a.title = words.join(" ").trim().into();
    if a.title.is_empty() && a.todo.is_none() && !["merge", "undo"].contains(&command) {
        return Err(stop(format!("用法：git wall {command} \"一句話說明\"")));
    }
    let done = match command {
        "start" => "已登記任務：",
        "help" => "已請隊友幫忙：",
        "card" => "已更新卡片：",
        "plan" => "已提議改計劃：",
        "done" => "已記下說明：",
        "undo" => "已收到，會在背景進行，結果顯示在協作牆",
        _ => "已收到，結束這一輪後開始",
    };
    let what = if a.title.is_empty() { a.todo.map_or(String::new(), |n| format!("任務 {n}")) } else { a.title.clone() };
    leave_note(root, a)?;
    println!("{done}{what}");
    Ok(())
}

/// Git 推送前執行。推的是主線、而且還有決定沒人同意，就不讓它推。
fn pre_push() -> Res<bool> {
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let Some(repo) = git::find_repo(&std::env::current_dir()?) else { return Ok(true) };
    let Some(config) = read_config(&repo.root) else { return Ok(true) };
    if std::env::var_os("WALL_PUSH").is_some() || read_login(&config.server).is_none() {
        return Ok(true);
    }
    let base = config.base.as_deref();
    let name = git::main_ref(&repo.root, base).map_or(base.unwrap_or("main").into(), |m| m.short(base));
    if !input.lines().any(|l| l.split(' ').nth(2) == Some(&format!("refs/heads/{name}"))) {
        return Ok(true);
    }
    match sync(&repo, &config, Extra::watch(8000).force()) {
        Ok(answer) => {
            let gate = answer.and_then(|a| a.gate).unwrap_or_default();
            if gate.is_empty() {
                return Ok(true);
            }
            eprintln!("協作牆：先不要推到主線。\n- {}\n到 {} 看卡片。", gate.join("\n- "), config.server);
            Ok(false)
        }
        Err(err) => {
            log(&format!("pre-push: {err}"));
            eprintln!("協作牆：目前連不上，這次沒有檢查有沒有等人同意的決定。");
            Ok(true)
        }
    }
}
