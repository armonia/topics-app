//! `services/keep-awake.ts`: the computer does not idle-sleep while an agent works.

use std::process::{Child, Command, Stdio};

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HelperCommand {
    pub cmd: String,
    pub args: Vec<String>,
}

/// The helper for a platform (`darwin`, `linux`, `win32`), or `None`.
pub fn helper_command(platform: &str, server_pid: u32) -> Option<HelperCommand> {
    let pid = server_pid.to_string();
    let make = |cmd: &str, args: Vec<String>| Some(HelperCommand { cmd: cmd.into(), args });
    let list = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    match platform {
        "darwin" => make("caffeinate", list(&["-i", "-w", &pid])),
        "linux" => make(
            "systemd-inhibit",
            list(&["--what=idle", "--who=Topics", "--why=An agent is working", "--mode=block", "tail", &format!("--pid={pid}"), "-f", "/dev/null"]),
        ),
        "win32" => {
            let script = format!(
                "Add-Type -Namespace T -Name P -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);';[T.P]::SetThreadExecutionState(0x80000001) | Out-Null;Wait-Process -Id {pid} -ErrorAction SilentlyContinue"
            );
            make("powershell", list(&["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script]))
        }
        _ => None,
    }
}

pub trait Helper: Send {
    /// False once the process has ended.
    fn alive(&mut self) -> bool;
    fn stop(&mut self);
}

impl Helper for Child {
    fn alive(&mut self) -> bool {
        matches!(self.try_wait(), Ok(None))
    }
    fn stop(&mut self) {
        let _ = self.kill();
        let _ = self.wait();
    }
}

pub fn spawn_helper(c: &HelperCommand) -> Option<Box<dyn Helper>> {
    Command::new(&c.cmd)
        .args(&c.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()
        .map(|child| Box::new(child) as Box<dyn Helper>)
}

type Start = Box<dyn Fn(&HelperCommand) -> Option<Box<dyn Helper>> + Send>;

pub struct KeepAwake {
    command: Option<HelperCommand>,
    start: Start,
    helper: Option<Box<dyn Helper>>,
    announced: bool,
}

impl KeepAwake {
    pub fn new(command: Option<HelperCommand>, start: Start) -> Self {
        Self { command, start, helper: None, announced: false }
    }

    pub fn held(&mut self) -> bool {
        // A helper that died is dropped: the next tick tries again.
        if self.helper.as_mut().is_some_and(|h| !h.alive()) {
            self.helper = None;
        }
        self.helper.is_some()
    }

    pub fn release(&mut self) -> Option<String> {
        let mut helper = self.helper.take()?;
        helper.stop();
        Some("[keep-awake] released".into())
    }

    /// `working` is asked only when the switch is on and no job is due.
    pub fn tick(&mut self, enabled: bool, due_soon: bool, working: impl FnOnce() -> Result<bool, String>) -> Option<String> {
        let (want, reason) = match (enabled, due_soon) {
            (false, _) => (false, ""),
            (true, true) => (true, "a scheduled job is due"),
            (true, false) => (working().unwrap_or(false), "a turn is in flight"),
        };
        if !want {
            self.announced = false;
            return self.release();
        }
        if self.held() {
            return None;
        }
        self.helper = (self.start)(self.command.as_ref()?);
        if self.helper.is_some() && !self.announced {
            self.announced = true;
            return Some(format!("[keep-awake] held while {reason}"));
        }
        None
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        self.release();
    }
}
