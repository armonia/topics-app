//! `realPhoneEnv`: real processes, files under a data directory the caller picks.

use std::io::{self, Read};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::inspector::{capture_console, find_inspector_socket, CaptureOptions, ConsoleCapture};
use super::{PhoneEnv, RunOptions, RunResult, Signal};

pub struct RealPhoneEnv {
    /// `APP_DATA_DIR`, or `~/.topics`.
    pub base: PathBuf,
    /// Absolute path of the playwright module the server resolves.
    pub playwright: Option<String>,
}

fn exit_code(status: ExitStatus) -> i32 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    status.code().unwrap_or(1)
}

fn command(cmd: &[String]) -> io::Result<Command> {
    let (program, args) =
        cmd.split_first().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "empty command"))?;
    let mut c = Command::new(program);
    c.args(args);
    Ok(c)
}

#[cfg(unix)]
fn signal(pid: u32, signal: Signal) {
    let Ok(pid) = i32::try_from(pid) else { return };
    // Zero and negative ids address whole groups: never from a state file.
    if pid > 1 {
        let number = match signal {
            Signal::Interrupt => libc::SIGINT,
            Signal::Terminate => libc::SIGTERM,
        };
        // SAFETY: `kill` takes two integers and has no memory effects.
        unsafe { libc::kill(pid, number) };
    }
}

#[cfg(windows)]
fn signal(pid: u32, _signal: Signal) {
    let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output();
}

fn reader(pipe: Option<impl Read + Send + 'static>) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut out = Vec::new();
        if let Some(mut p) = pipe {
            let _ = p.read_to_end(&mut out);
        }
        out
    })
}

/// Waits up to `limit`; `None` when still running.
fn wait_for(child: &mut Child, limit: Duration) -> io::Result<Option<ExitStatus>> {
    let end = Instant::now() + limit;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        if Instant::now() >= end {
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

impl PhoneEnv for RealPhoneEnv {
    fn platform(&self) -> String {
        match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            other => other,
        }
        .to_owned()
    }

    fn run(&self, cmd: &[String], options: RunOptions) -> io::Result<RunResult> {
        let mut child = command(cmd)?.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
        let (out, err) = (reader(child.stdout.take()), reader(child.stderr.take()));
        let limit = Duration::from_millis(options.timeout_ms.unwrap_or(30_000));
        let status = match wait_for(&mut child, limit)? {
            Some(status) => status,
            None => {
                signal(child.id(), Signal::Terminate);
                match wait_for(&mut child, Duration::from_secs(5))? {
                    Some(status) => status,
                    None => {
                        child.kill()?;
                        child.wait()?
                    }
                }
            }
        };
        let code = exit_code(status);
        let stdout = out.join().unwrap_or_default();
        let stderr = String::from_utf8_lossy(&err.join().unwrap_or_default()).into_owned();
        if let Some(file) = options.stdout_file {
            if code == 0 {
                std::fs::write(file, stdout)?;
            }
            return Ok(RunResult { code, stdout: String::new(), stderr });
        }
        Ok(RunResult { code, stdout: String::from_utf8_lossy(&stdout).into_owned(), stderr })
    }

    fn spawn(&self, cmd: &[String], max_seconds: f64) -> io::Result<u32> {
        let mut child = command(cmd)?.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
        let pid = child.id();
        // `max` first: unlike `clamp`, it also turns a NaN into zero.
        #[allow(clippy::manual_clamp)]
        let limit = Duration::from_secs_f64((max_seconds + 5.0).max(0.0).min(86_400.0));
        // SIGINT at the cap so the recorder can close the video file.
        std::thread::spawn(move || {
            if matches!(wait_for(&mut child, limit), Ok(None)) {
                signal(child.id(), Signal::Interrupt);
                let _ = child.wait();
            }
        });
        Ok(pid)
    }

    fn signal(&self, pid: u32, which: Signal) {
        signal(pid, which);
    }

    fn media_dir(&self) -> PathBuf {
        self.base.join("media").join("phone")
    }

    fn state_dir(&self) -> PathBuf {
        self.base.join("phone-sim")
    }

    fn has_playwright_webkit(&self) -> bool {
        let Some(module) = &self.playwright else { return false };
        let script = "const {webkit}=require(process.argv[1]);process.exit(require('fs').existsSync(webkit.executablePath())?0:1)";
        let cmd = ["node", "-e", script, module].map(str::to_owned);
        self.run(&cmd, RunOptions { timeout_ms: Some(15_000), stdout_file: None }).is_ok_and(|r| r.code == 0)
    }

    fn playwright_module(&self) -> Option<String> {
        self.playwright.clone()
    }

    fn inspect_console(&self, udid: &str, options: &CaptureOptions) -> Option<Result<ConsoleCapture, String>> {
        let run = |cmd: &[&str]| {
            let cmd: Vec<String> = cmd.iter().map(|s| (*s).to_owned()).collect();
            self.run(&cmd, RunOptions::default()).map(|r| (r.code, r.stdout))
        };
        Some(match find_inspector_socket(run, udid) {
            Ok(Some(socket)) => capture_console(&socket, options),
            Ok(None) => Err("webinspectord socket of the simulator not found".into()),
            Err(e) => Err(e.to_string()),
        })
    }

    fn sleep(&self, seconds: f64) {
        if seconds > 0.0 {
            std::thread::sleep(Duration::from_secs_f64(seconds.min(86_400.0)));
        }
    }

    // Windows has no load average: not measured there.
    #[cfg(unix)]
    fn load_per_core(&self) -> Option<f64> {
        let mut load = [0f64; 1];
        // SAFETY: one element is asked for and the buffer holds one.
        let read = unsafe { libc::getloadavg(load.as_mut_ptr(), 1) };
        let cores = std::thread::available_parallelism().map_or(1, std::num::NonZeroUsize::get);
        (read == 1 && load[0] > 0.0).then(|| load[0] / cores as f64)
    }

    #[cfg(not(unix))]
    fn load_per_core(&self) -> Option<f64> {
        None
    }

    fn now(&self) -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
    }
}
