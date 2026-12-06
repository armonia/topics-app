//! Which machine runs which scheduled job.
//!
//! Two machines may run this service: the main node (`principale`) and the desktop Mac (`mac`, jobs tied to the
//! desktop: backups, Reminders, Keychain, the work phone). A job must run on exactly one of them, also while the
//! main role moves from one machine to the other.
//!
//! The role is NOT a boot-time guess. It comes from a state file, `host-role` in the service folder, written by the
//! cutover and re-read before every single run (no restart needed for jobs):
//!
//! ```json
//! {"role":"mac","epoch":7,"since":"2026-11-28T10:00:00Z","before":"principale"}
//! ```
//!
//! - `role`: `principale`, `mac`, or `tutti` (one machine runs everything: only when there is ONE machine).
//! - `since`: the instant the role took effect. An occurrence due before it belongs to `before`. The cutover writes
//!   the SAME `since` on both machines, demoting the old one first: ownership of an occurrence depends on its due
//!   time, not on when a machine happens to read the file, so the two machines never both own it and never both
//!   miss it (see `tests/cron_host.rs`).
//! - `epoch`: only goes up. A file with an epoch lower than the effective minimum closes the machine: it is a stale
//!   restore, not a move of the role.
//!
//! The effective minimum epoch is the larger of two values:
//! - the highest epoch this process has already seen (in memory, lost on restart);
//! - `host-role-floor` in the same folder: one decimal integer, written ONLY by the cutover (`tools/cutover.sh`),
//!   never by this service, which only reads it. It survives restarts: after one, an old `tutti` file put back does
//!   not switch everything on again on a machine that was demoted. While the floor exists, a role without an epoch
//!   (a bare word, or JSON without `epoch`) closes too, and a floor that does not parse closes.
//!
//! A bare word (`principale`) is accepted for a hand-written file; it has no `since`, so it owns every occurrence.
//! `JARVIS_HOST_ROLE` overrides the folder entirely when set and not empty (tests, a one-off run): file and floor are
//! not read.
//!
//! Legacy single machine: NO `host-role` file (not found) and no trace of a handoff in the folder (`handoff-out`,
//! `handoff-at`, `handoff-epoch`, `host-role-floor`) is a machine set up before roles existed: it runs everything
//! (`tutti`), as it always did. Closing it would stop a live single machine silently the moment the new binary takes
//! over. `cutover-done` is NOT a handoff trace: it belongs to an earlier, unrelated migration.
//!
//! Anything else that is missing, empty, unreadable or unknown means CLOSED: no job runs. A file that exists but is
//! empty or wrong, or a missing file in a folder that has been through a handoff, never falls back to running
//! everything.
//!
//! Why not the main-role logic of the Topics app: it decides which Topics dispatcher leads, keys machines by the id
//! of their pairing and needs Topics up; this service must decide with Topics down, from its own folder alone.
use chrono::{DateTime, Utc};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Role {
    /// No valid role: nothing runs.
    #[default]
    Closed,
    /// One machine runs every job (single-machine setup, written explicitly as `tutti`).
    All,
    Principale,
    Mac,
}

impl Role {
    /// Exact, lowercase words only: a typo must close, not guess.
    pub fn parse(s: &str) -> Option<Role> {
        match s.trim() {
            "principale" => Some(Role::Principale),
            "mac" => Some(Role::Mac),
            "tutti" => Some(Role::All),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Role::Closed => "chiuso",
            Role::All => "tutti",
            Role::Principale => "principale",
            Role::Mac => "mac",
        }
    }

    /// The service on a `mac` machine runs only its scheduler: the channels (WhatsApp, Discord, Telegram) belong to
    /// the main node, two WhatsApp devices at once are forbidden. A closed machine opens no channel either.
    pub fn opens_channels(self) -> bool {
        matches!(self, Role::All | Role::Principale)
    }
}

/// The host a job declares. Absent = `principale`; anything else than the two exact words is `Unknown`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobHost {
    Principale,
    Mac,
    Unknown(String),
}

pub fn job_host(host: Option<&str>) -> JobHost {
    match host {
        None | Some("principale") => JobHost::Principale,
        Some("mac") => JobHost::Mac,
        Some(other) => JobHost::Unknown(other.to_string()),
    }
}

/// The role of this machine as read now, with what is needed to decide an occurrence.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HostState {
    pub role: Role,
    pub epoch: Option<u64>,
    pub since: Option<DateTime<Utc>>,
    /// The role this machine had before `since`. Absent = closed before `since`.
    pub before: Role,
    /// Why the machine is closed, for the log; for an open machine, a note on an implicit role (legacy), else empty.
    pub why: String,
}

/// What to do with one occurrence of a job on this machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Run,
    /// Another machine owns it (or may own it soon, during a cutover).
    NotHere,
    /// The machine has no valid role.
    Closed(String),
    /// The job's host is not a known word: warned, never run.
    BadHost(String),
}

impl HostState {
    pub fn fixed(role: Role) -> Self {
        HostState { role, ..Default::default() }
    }

    fn role_at(&self, due: DateTime<Utc>) -> Role {
        match self.since {
            Some(s) if due < s => self.before,
            _ => self.role,
        }
    }

    /// Does this machine run the occurrence of `host` due at `due`?
    pub fn decide(&self, host: Option<&str>, due: DateTime<Utc>) -> Decision {
        let h = job_host(host);
        if let JobHost::Unknown(s) = &h {
            return Decision::BadHost(s.clone());
        }
        let role = self.role_at(due);
        match (role, h) {
            (Role::Closed, _) => Decision::Closed(if self.why.is_empty() { "nessun ruolo".into() } else { self.why.clone() }),
            (Role::All, _) | (Role::Principale, JobHost::Principale) | (Role::Mac, JobHost::Mac) => Decision::Run,
            _ => Decision::NotHere,
        }
    }

    /// Does the CURRENT role run this job at all (listing, manual runs)?
    pub fn lists(&self, host: Option<&str>) -> bool {
        HostState { since: None, ..self.clone() }.decide(host, Utc::now()) == Decision::Run
    }
}

fn closed(why: impl Into<String>) -> HostState {
    HostState { why: why.into(), ..Default::default() }
}

/// Parse the content of a `host-role` file (or of `JARVIS_HOST_ROLE`).
pub fn parse_state(raw: &str) -> HostState {
    let t = raw.trim();
    if t.is_empty() {
        return closed("ruolo vuoto");
    }
    if !t.starts_with('{') {
        return match Role::parse(t) {
            Some(role) => HostState::fixed(role),
            None => closed(format!("ruolo sconosciuto {t:?}")),
        };
    }
    #[derive(serde::Deserialize)]
    struct F {
        role: String,
        epoch: Option<u64>,
        since: Option<String>,
        before: Option<String>,
    }
    let f: F = match serde_json::from_str(t) {
        Ok(f) => f,
        Err(e) => return closed(format!("file del ruolo illeggibile: {e}")),
    };
    let Some(role) = Role::parse(&f.role) else { return closed(format!("ruolo sconosciuto {:?}", f.role)) };
    let since = match f.since.as_deref().map(DateTime::parse_from_rfc3339) {
        None => None,
        Some(Ok(s)) => Some(s.with_timezone(&Utc)),
        Some(Err(e)) => return closed(format!("since illeggibile: {e}")),
    };
    let before = match f.before.as_deref() {
        None => Role::Closed,
        Some(b) => match Role::parse(b) {
            Some(r) => r,
            None => return closed(format!("before sconosciuto {b:?}")),
        },
    };
    HostState { role, epoch: f.epoch, since, before, why: String::new() }
}

/// Where the role comes from. `File` is the service: it re-reads the folder's `host-role` on every call.
pub enum RoleSource {
    Fixed(HostState),
    File { dir: std::path::PathBuf, max_epoch: std::sync::Mutex<Option<u64>> },
}

impl RoleSource {
    pub fn file(dir: &std::path::Path) -> Self {
        RoleSource::File { dir: dir.to_path_buf(), max_epoch: Default::default() }
    }

    pub fn read(&self) -> HostState {
        match self {
            RoleSource::Fixed(s) => s.clone(),
            RoleSource::File { dir, max_epoch } => {
                // the floor on disk is applied by `read_dir_state`; here the highest epoch seen by this process
                let st = read_dir_state(dir);
                // a lower epoch than one already seen is an old file put back: it closes, it does not move the role back
                let mut seen = max_epoch.lock().unwrap();
                match (st.epoch, *seen) {
                    (Some(e), Some(m)) if e < m => closed(format!("epoca {e} più vecchia di {m} già vista")),
                    (Some(e), _) => {
                        *seen = Some(e);
                        st
                    }
                    _ => st,
                }
            }
        }
    }
}

/// Files whose presence says the folder has been through a handoff: a missing `host-role` there is a fault, not a
/// legacy single machine.
pub const HANDOFF_TRACES: [&str; 4] = ["handoff-out", "handoff-at", "handoff-epoch", "host-role-floor"];

/// The note of the implicit legacy role.
pub const LEGACY_NOTE: &str = "nessun host-role e nessun passaggio: macchina singola, fa tutto";

/// `JARVIS_HOST_ROLE` when set and not empty, else the `host-role` file checked against `host-role-floor`, else the
/// legacy single machine (no file, no handoff trace), else closed.
pub fn read_dir_state(dir: &std::path::Path) -> HostState {
    if let Some(v) = crate::envvar::var("JARVIS_HOST_ROLE").ok().filter(|v| !v.trim().is_empty()) {
        return parse_state(&v);
    }
    let floor = match std::fs::read_to_string(dir.join("host-role-floor")) {
        Ok(s) => match s.trim().parse::<u64>() {
            Ok(f) => Some(f),
            Err(_) => return closed(format!("host-role-floor illeggibile: {:?}", s.trim())),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return closed(format!("host-role-floor illeggibile: {e}")),
    };
    let st = match std::fs::read_to_string(dir.join("host-role")) {
        Ok(s) => parse_state(&s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return match HANDOFF_TRACES.iter().find(|t| dir.join(t).exists()) {
                Some(t) => closed(format!("manca il file host-role e c'è un passaggio ({t})")),
                None => HostState { why: LEGACY_NOTE.into(), ..HostState::fixed(Role::All) },
            };
        }
        Err(e) => return closed(format!("file host-role illeggibile: {e}")),
    };
    match (floor, st.role, st.epoch) {
        (None, ..) | (_, Role::Closed, _) => st,
        (Some(m), _, None) => closed(format!("ruolo senza epoca ma il minimo è {m}")),
        (Some(m), _, Some(e)) if e < m => closed(format!("epoca {e} più vecchia del minimo {m}")),
        _ => st,
    }
}

/// What the running service decided at startup, in `service-role` of its folder (atomic write). `health` compares it
/// with the role read now: a role file changed under a live service does not open or close its channels by itself.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ServiceRole {
    pub pid: u32,
    /// The role read at startup (`Role::as_str`).
    pub role: String,
    pub channels: bool,
    /// `JARVIS_RELAY_CMD` was set: messages of a machine without channels reach the main node.
    pub relay: bool,
}

pub const SERVICE_ROLE: &str = "service-role";

pub fn write_service_role(dir: &std::path::Path, s: &ServiceRole) -> std::io::Result<()> {
    let tmp = dir.join(format!("{SERVICE_ROLE}.tmp"));
    std::fs::write(&tmp, serde_json::to_string(s).map_err(std::io::Error::other)? + "\n")?;
    std::fs::rename(tmp, dir.join(SERVICE_ROLE))
}

/// `None` when missing or unreadable.
pub fn read_service_role(dir: &std::path::Path) -> Option<ServiceRole> {
    serde_json::from_str(&std::fs::read_to_string(dir.join(SERVICE_ROLE)).ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_empty_or_miscased_closes() {
        assert_eq!(parse_state("").role, Role::Closed);
        assert_eq!(parse_state("Principale").role, Role::Closed);
        assert_eq!(parse_state("any").role, Role::Closed);
        assert_eq!(parse_state("{\"role\":\"Mac\"}").role, Role::Closed);
        assert_eq!(parse_state("principale\n").role, Role::Principale);
        assert_eq!(parse_state("tutti").role, Role::All);
    }

    #[test]
    fn a_miscased_job_host_is_reported_not_run() {
        let s = HostState::fixed(Role::All);
        assert_eq!(s.decide(Some("Mac"), Utc::now()), Decision::BadHost("Mac".into()));
        assert_eq!(s.decide(None, Utc::now()), Decision::Run);
    }
}
