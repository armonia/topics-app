//! Keeps the Mac awake only while there is work to do.
//!
//! On 26/11 a turn started in a 3 second DarkWake of the sleeping Mac, the WhatsApp link was down, and the turn failed with
//! "no activity for 3 minutes": the notice made 14 attempts and was revoked, 6 h 25 min of silence. While a turn runs or an
//! outbox row waits to be sent (or retried), the service holds a system assertion (`caffeinate -i -w <pid>`); the moment
//! it is idle the assertion is released and the Mac may sleep again. No-op outside macOS; `JARVIS_KEEP_AWAKE=0` turns it off.
use crate::store::Db;
use std::process::{Child, Command, Stdio};

/// Is there something the Mac must stay awake for: a turn in progress, or outbox rows pending (to send or to retry)?
pub fn busy(db: &Db) -> bool {
    db.lock()
        .unwrap()
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM turns WHERE status = 'pending') OR EXISTS (SELECT 1 FROM outbox WHERE status IN ('pending', 'sending'))",
            [],
            |r| r.get::<_, bool>(0),
        )
        .unwrap_or(false)
}

/// `JARVIS_KEEP_AWAKE`: on unless set to 0, off, no or false.
pub fn enabled_by_env() -> bool {
    crate::envvar::var("JARVIS_KEEP_AWAKE").map_or(true, |v| !matches!(v.trim().to_lowercase().as_str(), "0" | "off" | "no" | "false"))
}

/// The assertion held while busy: a child process that is killed on release. Dropping it releases too.
pub struct Keeper {
    /// Command to run to hold the assertion; empty = nothing to hold (disabled, or not macOS).
    cmd: Vec<String>,
    child: Option<Child>,
}

impl Keeper {
    /// The real one: `caffeinate -i -w <this pid>` on macOS (also ends by itself if the service dies), nothing elsewhere or
    /// when disabled by `JARVIS_KEEP_AWAKE`.
    pub fn system() -> Self {
        let cmd = if cfg!(target_os = "macos") && enabled_by_env() {
            vec!["/usr/bin/caffeinate".to_string(), "-i".into(), "-w".into(), std::process::id().to_string()]
        } else {
            vec![]
        };
        Self { cmd, child: None }
    }

    /// A keeper that runs `cmd` as its assertion (tests use a stand-in for caffeinate).
    pub fn with_command(cmd: Vec<String>) -> Self {
        Self { cmd, child: None }
    }

    /// Holds the assertion while `want`, releases it otherwise. Safe to call every few seconds.
    pub fn sync(&mut self, want: bool) {
        if let Some(c) = self.child.as_mut() {
            // a holder that died by itself is started again on the next busy round
            if c.try_wait().ok().flatten().is_some() {
                self.child = None;
            }
        }
        if want && self.child.is_none() && !self.cmd.is_empty() {
            self.child = Command::new(&self.cmd[0]).args(&self.cmd[1..]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().ok();
        } else if !want {
            self.release();
        }
    }

    pub fn holding(&mut self) -> bool {
        self.child.as_mut().is_some_and(|c| c.try_wait().ok().flatten().is_none())
    }

    fn release(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Drop for Keeper {
    fn drop(&mut self) {
        self.release();
    }
}
