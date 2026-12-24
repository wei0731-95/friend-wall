//! 執行其他程式。Windows 上不能跳出黑色視窗，背景程式也不能抓著呼叫者的輸出。
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

pub struct Out {
    pub ok: bool,
    pub out: Vec<u8>,
    pub err: String,
}
impl Out {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.out).into_owned()
    }
}

pub fn quiet(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

/// 執行完才回來。超過時間就停掉，當作失敗。
pub fn run(cmd: &mut Command, input: &[u8], timeout: Duration) -> Out {
    let failed = |err: String| Out { ok: false, out: vec![], err };
    let mut child = match quiet(cmd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
        Ok(child) => child,
        Err(err) => return failed(err.to_string()),
    };
    let (mut stdin, mut stdout, mut stderr) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let input = input.to_vec();
    std::thread::spawn(move || stdin.write_all(&input));
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let errors = std::thread::spawn(move || {
            let mut buf = vec![];
            let _ = stderr.read_to_end(&mut buf);
            buf
        });
        let mut buf = vec![];
        let _ = stdout.read_to_end(&mut buf);
        let _ = send.send((buf, errors.join().unwrap_or_default()));
    });
    match receive.recv_timeout(timeout) {
        Ok((out, err)) => Out { ok: child.wait().is_ok_and(|s| s.success()), out, err: String::from_utf8_lossy(&err).trim().into() },
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            failed("太久沒有回應".into())
        }
    }
}

/// 用系統的 shell 執行一行指令，跟使用者自己在終端機打一樣。
pub fn shell(line: &str) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("cmd");
        cmd.raw_arg(format!("/d /s /c \"{line}\""));
        cmd
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let mut cmd = Command::new("sh");
        cmd.args(["-c", line]).process_group(0);
        cmd
    }
}

/// 連同它叫起來的程式一起停掉。
pub fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    let _ = quiet(Command::new("taskkill").args(["/pid", &child.id().to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null())).status();
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
}

#[cfg(windows)]
pub fn alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject};
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return false;
        }
        let running = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
        CloseHandle(handle);
        running
    }
}
#[cfg(unix)]
pub fn alive(pid: u32) -> bool {
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

/// 啟動一個跟呼叫者完全無關的背景程式。
/// Windows 預設會讓子程式繼承 AI 工具的輸出，背景程式活著，codex exec 之類的指令就不會結束，所以要自己呼叫系統功能。
#[cfg(windows)]
pub fn detach(exe: &Path, args: &[&str], cwd: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
    };
    let wide = |s: &std::ffi::OsStr| s.encode_wide().chain([0]).collect::<Vec<u16>>();
    let line = std::iter::once(exe.to_string_lossy().into_owned()).chain(args.iter().map(|a| a.to_string())).map(|a| format!("\"{a}\"")).collect::<Vec<_>>().join(" ");
    let (app, dir) = (wide(exe.as_os_str()), wide(cwd.as_os_str()));
    // AI 工具結束時可能會關掉它叫起來的所有程式，能脫離就脫離。
    for flags in [CREATE_BREAKAWAY_FROM_JOB, 0] {
        let mut line = wide(line.as_ref());
        unsafe {
            let mut start: STARTUPINFOW = std::mem::zeroed();
            start.cb = size_of::<STARTUPINFOW>() as u32;
            let mut info: PROCESS_INFORMATION = std::mem::zeroed();
            let made = CreateProcessW(
                app.as_ptr(), line.as_mut_ptr(), std::ptr::null(), std::ptr::null(), 0,
                CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | flags, std::ptr::null(), dir.as_ptr(), &start, &mut info,
            );
            if made != 0 {
                CloseHandle(info.hThread);
                CloseHandle(info.hProcess);
                return Ok(());
            }
        }
    }
    Err(std::io::Error::last_os_error())
}
#[cfg(unix)]
pub fn detach(exe: &Path, args: &[&str], cwd: &Path) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new(exe);
    cmd.args(args).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    cmd.spawn().map(|_| ())
}

/// 用預設瀏覽器打開網址
pub fn browse(url: &str) -> bool {
    if std::env::var_os("WALL_NO_BROWSER").is_some() {
        return false;
    }
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    } else {
        let mut c = Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" });
        c.arg(url);
        c
    };
    quiet(&mut cmd).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}
