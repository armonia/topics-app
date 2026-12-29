//! `primary switch <machine>`, run on the current primary
//! (`primary-switch-run.ts`). The order is the guarantee:
//!
//!  1. drain: no new card starts; the work in flight finishes, or is parked
//!     back in the queue with a note once the wait is over;
//!  2. fence: from here every request that writes is refused and nothing writes
//!     the database, so a write made during the drain is in the copy and a write
//!     after it is never accepted and then lost;
//!  3. snapshot + `integrity_check` + row counts, equal to the live ones;
//!  4. ship the DB, the state files and the transcripts;
//!  5. the `sent` marker goes to disk, THEN the commit leaves;
//!  6. accepted: this server waits, still fenced, until the receiver restarted
//!     and says it is the primary. A restore that failed there is dropped;
//!  7. confirmed: this server records the new primary at epoch+1, marks itself
//!     `pending-set-aside` and restarts, and the boot sets its DB aside.
//!
//! A refusal before the commit, or an explicit no to it, undoes everything. A
//! commit whose answer never came is NOT undone: two primaries is the one
//! outcome worse than a stopped one. That case records `uncertain` on disk,
//! gives up the role and stays fenced until a person checks the other computer
//! (`bun run primary reclaim`).
//!
//! One difference from Bun: there the copy is taken and the fence raised in one
//! synchronous block. Here other threads keep running, so the fence goes up
//! first and the copy is taken behind it.

use std::collections::HashSet;
use std::future::Future;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{Connection, OpenFlags};

use super::fsx::{self, remove_all};
use super::holder::random_uuid;
use super::markers::{write_retired, RetiredPhase, RetiredState, RETIRED_FILE};
use super::role::PrimaryRole;
use super::switch::{
    count_rows, sha256_file, snapshot_database, BundleSource, RowCounts, Switch, SwitchDirs, DB_NAME, OUTGOING_DIR,
};

pub const SWITCH_REASON: &str = "primary switch";
// allow-italian: a card note the person reads on the board
pub const PARK_NOTE: &str = "Passaggio del principale in corso: la card riparte da capo sul nuovo principale.";

pub const DEFAULT_DRAIN: Duration = Duration::from_secs(15 * 60);
/// The receiver copies every attachment before it opens the DB: gigabytes of media take minutes.
pub const DEFAULT_CONFIRM: Duration = Duration::from_secs(30 * 60);
pub const DEFAULT_CHUNK: usize = 32 * 1024 * 1024;
pub const DEFAULT_POLL: Duration = Duration::from_secs(2);

/// The target, as the machines table knows it.
#[derive(Debug, Clone, Serialize)]
pub struct SwitchTarget {
    pub id: String,
    pub hostname: String,
    pub name: String,
}

/// Something still working: a card (with its task), a chat, or a scheduled job run.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WorkInFlight {
    pub task_id: Option<String>,
    pub scheduled_job_id: Option<String>,
    pub session_key: String,
}

/// What the receiver said to the commit. `Refused` is an explicit no: safe to undo.
#[derive(Debug, Clone, PartialEq)]
pub enum CommitAnswer {
    Accepted { counts: Value },
    Refused { code: String, error: String },
    Unknown { error: String },
}

/// What the receiver says of its restore, asked with the commit's one-time secret.
#[derive(Debug, Clone, PartialEq)]
pub enum ConfirmAnswer {
    /// It is the primary; `warning` when its replica did not start again.
    Restored { warning: Option<String> },
    Failed { error: String },
    /// Still restarting, unreachable, or the restore did not run yet.
    Waiting,
}

/// The live server and the receiver, as the switch needs them.
pub trait SwitchHost: Send + Sync {
    fn drain(&self, reason: &str);
    fn undrain(&self, reason: &str);
    /// `Err` when somebody cannot be asked: unknown is never "nothing runs".
    fn still_working(&self) -> impl Future<Output = Result<Vec<WorkInFlight>, String>> + Send;
    /// Stops one piece of work for good: the turn is cut and a card goes back to the queue with the note.
    fn park(&self, work: &WorkInFlight, note: &str) -> impl Future<Output = Result<(), String>> + Send;
    /// Turns the write fence on (with its state) or off. `Err` when writes could not be stopped.
    fn set_fence(&self, retired: Option<RetiredState>) -> Result<(), String>;
    fn upload(&self, name: &str, offset: u64, bytes: Vec<u8>) -> impl Future<Output = Result<(), String>> + Send;
    fn commit(&self, manifest: &Value) -> impl Future<Output = CommitAnswer> + Send;
    /// Names the receiver already holds with the same size and hash, and why the lookup failed when it did.
    fn already_there(&self, files: &[Value]) -> impl Future<Output = (Vec<String>, Option<String>)> + Send;
    fn confirm(&self, secret: &str) -> impl Future<Output = ConfirmAnswer> + Send;
    /// Tells the receiver to drop a restore that failed; true once it did.
    fn abandon(&self, secret: &str) -> impl Future<Output = bool> + Send;
    fn restart_self(&self);
}

pub struct SwitchRun {
    /// The live database file.
    pub database: PathBuf,
    pub state_dir: PathBuf,
    pub secrets_dir: PathBuf,
    pub app_data_dir: PathBuf,
    pub projects_dir: PathBuf,
    /// The data folder inside the state root (views, kept transcripts).
    pub data_dir: PathBuf,
    pub home: String,
    pub switch: Arc<Switch>,
    pub role: Arc<PrimaryRole>,
    pub local_machine_id: String,
    pub target: SwitchTarget,
    pub drain_timeout: Duration,
    /// How long the receiver has to restart and restore before the switch is `uncertain`.
    pub confirm_timeout: Duration,
    pub poll: Duration,
    pub chunk_bytes: usize,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchReport {
    pub ok: bool,
    /// `refused`: nothing changed. `uncertain`: fenced, check the other computer before anything else.
    pub outcome: &'static str,
    pub step: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lookup_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch: Option<i64>,
    pub target: SwitchTarget,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counts: Option<RowCounts>,
    pub parked: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcripts: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
}

/// How a step ended the switch: undone, or left fenced because the commit may have been taken.
enum Stop {
    Undo(String),
    Uncertain(String, Option<RowCounts>),
}

struct Progress {
    step: &'static str,
    fenced: bool,
    epoch: i64,
    parked: Vec<String>,
    lookup_note: Option<String>,
}

struct Done {
    counts: RowCounts,
    files: usize,
    transcripts: usize,
    bytes: u64,
    warning: Option<String>,
}

fn said(error: impl std::fmt::Display) -> String {
    error.to_string()
}

impl SwitchRun {
    fn report(&self, ok: bool, outcome: &'static str, step: &'static str) -> SwitchReport {
        SwitchReport {
            ok,
            outcome,
            step,
            error: None,
            warning: None,
            lookup_note: None,
            epoch: None,
            target: self.target.clone(),
            counts: None,
            parked: Vec::new(),
            files: None,
            transcripts: None,
            bytes: None,
        }
    }

    fn marker(&self, epoch: i64, phase: RetiredPhase) -> RetiredState {
        RetiredState { epoch, to_machine_id: self.target.id.clone(), to_name: Some(self.target.name.clone()), at: fsx::now_iso(), phase }
    }

    fn outgoing(&self) -> PathBuf {
        self.state_dir.join(OUTGOING_DIR)
    }

    fn undo(&self, host: &impl SwitchHost, p: &Progress, error: &str) {
        let _ = remove_all(&self.app_data_dir.join(RETIRED_FILE));
        if p.fenced {
            if let Err(why) = host.set_fence(None) {
                (self.log)(&format!("[primary] switch to {}: the fence did not come down: {why}", self.target.name));
            }
        }
        host.undrain(SWITCH_REASON);
        let _ = remove_all(&self.outgoing());
        (self.log)(&format!("[primary] switch to {} refused at {}: {error}; this server stays the primary", self.target.name, p.step));
    }

    /// The commit may have been taken: record it on disk, give up the role (a
    /// stopped primary beats two), keep the fence, drop the outgoing copy. Each
    /// piece is tried on its own so one failure does not skip the others.
    fn uncertain(&self, host: &impl SwitchHost, p: &Progress, error: &str) {
        let state = self.marker(p.epoch, RetiredPhase::Uncertain);
        let attempts: [(&str, Result<(), String>); 4] = [
            ("fence", host.set_fence(Some(state.clone()))),
            ("marker", write_retired(&self.app_data_dir, &state).map_err(said)),
            ("role", self.role.adopt(&self.target.id, p.epoch).map(drop)),
            ("outgoing", remove_all(&self.outgoing()).map_err(said)),
        ];
        for (what, attempt) in attempts {
            if let Err(why) = attempt {
                (self.log)(&format!("[primary] switch to {}: could not record the uncertain {what}: {why}", self.target.name));
            }
        }
        (self.log)(&format!(
            "[primary] switch to {} at {}: {error}; this server stays fenced and is no longer the primary until the other computer is checked",
            self.target.name, p.step
        ));
    }
}

/// Runs a switch to its end. It must not be dropped half way: spawn it.
pub async fn run_primary_switch(run: &SwitchRun, host: &impl SwitchHost) -> SwitchReport {
    let refused_at_check = |error: &str| {
        let mut report = run.report(false, "refused", "check");
        report.error = Some(error.into());
        report
    };
    if !run.role.is_primary() {
        return refused_at_check("this server is not the primary");
    }
    if run.target.id == run.local_machine_id {
        return refused_at_check("the target is this computer");
    }
    let mut p = Progress { step: "drain", fenced: false, epoch: run.role.epoch() + 1, parked: Vec::new(), lookup_note: None };
    let ended = hand_over(run, host, &mut p).await;
    let mut report = match ended {
        Ok(done) => {
            let mut report = run.report(true, "switched", p.step);
            (report.counts, report.files, report.transcripts, report.bytes) =
                (Some(done.counts), Some(done.files), Some(done.transcripts), Some(done.bytes));
            report.warning = done.warning;
            report.lookup_note = p.lookup_note.clone();
            report
        }
        Err(Stop::Undo(error)) => {
            run.undo(host, &p, &error);
            let mut report = run.report(false, "refused", p.step);
            report.error = Some(error);
            report
        }
        Err(Stop::Uncertain(error, counts)) => {
            run.uncertain(host, &p, &error);
            let mut report = run.report(false, "uncertain", p.step);
            report.error = Some(error);
            report.counts = counts;
            report
        }
    };
    report.epoch = Some(p.epoch);
    report.parked = p.parked;
    report
}

/// Opened to copy: `VACUUM INTO` reads, and the fence holds the write lock.
fn open_source(database: &Path) -> Result<Connection, String> {
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(said)?;
    db.busy_timeout(Duration::from_secs(10)).map_err(said)?;
    Ok(db)
}

struct Bundle {
    counts: RowCounts,
    sources: Vec<BundleSource>,
    files: Vec<Value>,
    transcripts: usize,
    bytes: u64,
}

/// The copy of the DB and every file that goes with it, hashed.
fn bundle(run: &SwitchRun, p: &mut Progress) -> Result<Bundle, String> {
    p.step = "snapshot";
    let db = open_source(&run.database)?;
    let db_copy = run.outgoing().join(DB_NAME);
    let counts = snapshot_database(&db, &db_copy)?;
    let live = count_rows(&db)?;
    if counts != live {
        let json = |c| serde_json::to_value(c).map(|v| js::stringify(&v)).unwrap_or_default();
        return Err(format!("the copy counts {}, the live DB {}", json(counts), json(live)));
    }

    p.step = "bundle";
    let dirs = SwitchDirs {
        state_dir: run.state_dir.clone(),
        secrets_dir: run.secrets_dir.clone(),
        app_data_dir: run.app_data_dir.clone(),
        data_dir: run.data_dir.clone(),
    };
    let transcripts = run.switch.collect_transcripts(&db, &run.projects_dir)?;
    let attachments = run.switch.collect_attachment_files(&dirs, &transcripts, Some(&db), &run.home)?;
    let mut sources = vec![BundleSource { name: DB_NAME.into(), source: db_copy }];
    sources.extend(run.switch.collect_state_files(&dirs)?);
    let transcript_count = transcripts.len();
    sources.extend(transcripts);
    sources.extend(attachments);
    let mut files = Vec::new();
    let mut bytes = 0;
    for s in &sources {
        let meta = std::fs::metadata(&s.source).map_err(said)?;
        let mtime_ms = meta.modified().map_err(said)?.duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0);
        bytes += meta.len();
        files.push(json!({ "name": s.name, "size": meta.len(), "sha256": sha256_file(&s.source).map_err(said)?, "mtimeMs": mtime_ms }));
    }
    Ok(Bundle { counts, sources, files, transcripts: transcript_count, bytes })
}

async fn ship_file(run: &SwitchRun, host: &impl SwitchHost, name: &str, source: &Path) -> Result<(), String> {
    let mut file = std::fs::File::open(source).map_err(said)?;
    let size = file.metadata().map_err(said)?.len();
    // An empty file still has to exist on the other side.
    if size == 0 {
        return host.upload(name, 0, Vec::new()).await;
    }
    let mut offset = 0;
    while offset < size {
        let length = (size - offset).min(run.chunk_bytes as u64) as usize;
        let mut chunk = vec![0; length];
        tokio::task::block_in_place(|| file.seek(SeekFrom::Start(offset)).and_then(|_| file.read_exact(&mut chunk))).map_err(said)?;
        host.upload(name, offset, chunk).await?;
        offset += length as u64;
    }
    Ok(())
}

async fn hand_over(run: &SwitchRun, host: &impl SwitchHost, p: &mut Progress) -> Result<Done, Stop> {
    let log = run.log.as_ref();
    let target = &run.target;
    let epoch = p.epoch;
    host.drain(SWITCH_REASON);
    log(&format!("[primary] switch to {} ({}) at epoch {epoch}: drain started", target.name, target.id));
    let deadline = tokio::time::Instant::now() + run.drain_timeout;
    while !host.still_working().await.map_err(Stop::Undo)?.is_empty() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(run.poll).await;
    }
    p.step = "park";
    for work in host.still_working().await.map_err(Stop::Undo)? {
        host.park(&work, PARK_NOTE).await.map_err(Stop::Undo)?;
        p.parked.push(work.task_id.clone().unwrap_or_else(|| work.session_key.clone()));
    }

    p.step = "fence";
    p.fenced = true;
    host.set_fence(Some(run.marker(epoch, RetiredPhase::Fencing))).map_err(Stop::Undo)?;
    let Bundle { counts, sources, files, transcripts, bytes } = tokio::task::block_in_place(|| bundle(run, p)).map_err(Stop::Undo)?;
    // Only its hash travels; the secret stays in this process and asks the receiver how the restore went.
    let secret = format!("{}{}", random_uuid(), random_uuid()).replace('-', "");
    let manifest = json!({
        "version": 1, "epoch": epoch, "toMachineId": target.id, "toHostname": target.hostname,
        "fromMachineId": run.local_machine_id, "createdAt": fsx::now_iso(), "counts": counts, "files": files,
        "confirmSha256": sha256_of(&secret),
    });

    p.step = "upload";
    let (skip, note) = host.already_there(&files).await;
    if let Some(note) = note {
        log(&format!("[primary] switch to {}: {note}", target.name));
        p.lookup_note = Some(note);
    }
    let skip: HashSet<String> = skip.into_iter().collect();
    // The DB is never skipped: its first chunk is what clears the staging folder.
    for s in sources.iter().filter(|s| s.name == DB_NAME || !skip.contains(&s.name)) {
        ship_file(run, host, &s.name, &s.source).await.map_err(Stop::Undo)?;
    }

    p.step = "seal";
    // On disk BEFORE the commit leaves: from here a crash, a lost answer or a restart boots fenced and as a secondary.
    let sent = run.marker(epoch, RetiredPhase::Sent);
    write_retired(&run.app_data_dir, &sent).map_err(|e| Stop::Undo(said(e)))?;
    host.set_fence(Some(sent)).map_err(Stop::Undo)?;

    p.step = "commit";
    let ours = serde_json::to_value(counts).unwrap_or(Value::Null);
    match host.commit(&manifest).await {
        CommitAnswer::Refused { code, error } => return Err(Stop::Undo(format!("{code}: {error}"))),
        CommitAnswer::Unknown { error } => return Err(Stop::Uncertain(format!("the commit got no answer ({error})"), Some(counts))),
        CommitAnswer::Accepted { counts: theirs } => {
            let same = ["tasks", "messages", "topics"].iter().all(|t| theirs[*t].as_f64() == ours[*t].as_f64());
            if !same {
                let error = format!("the new primary reports {}, the copy {}", js::stringify(&theirs), js::stringify(&ours));
                return Err(Stop::Uncertain(error, Some(counts)));
            }
        }
    }

    // Accepted is not restored: the receiver restarts and copies the files first. This server stays
    // fenced (`sent`) and does not retire until the receiver says it IS the primary.
    p.step = "confirm";
    let confirm_by = tokio::time::Instant::now() + run.confirm_timeout;
    let warning = loop {
        match host.confirm(&secret).await {
            ConfirmAnswer::Restored { warning } => break warning,
            ConfirmAnswer::Failed { error } => {
                p.step = "abandon";
                if !host.abandon(&secret).await {
                    return Err(Stop::Uncertain(format!("the new primary could not restore ({error}) and did not drop the copy"), Some(counts)));
                }
                return Err(Stop::Undo(format!("the new primary could not restore: {error}")));
            }
            ConfirmAnswer::Waiting => {}
        }
        if tokio::time::Instant::now() >= confirm_by {
            return Err(Stop::Uncertain("the new primary did not confirm the restore in time".into(), Some(counts)));
        }
        tokio::time::sleep(run.poll).await;
    };

    p.step = "retire";
    // The retired marker before the role: a crash in between still boots fenced and sets the DB aside.
    let retired = run.marker(epoch, RetiredPhase::PendingSetAside);
    let unsure = |error: String| Stop::Uncertain(error, None);
    write_retired(&run.app_data_dir, &retired).map_err(|e| unsure(said(e)))?;
    host.set_fence(Some(retired)).map_err(unsure)?;
    run.role.adopt(&target.id, epoch).map_err(unsure)?;
    let _ = remove_all(&run.outgoing());
    log(&format!(
        "[primary] handed over to {} at epoch {epoch}: {}, {transcripts} transcript files; restarting to set this DB aside",
        target.name,
        js::stringify(&ours)
    ));
    if let Some(warning) = &warning {
        log(&format!("[primary] the new primary {} needs a hand: {warning}", target.name));
    }
    host.restart_self();
    Ok(Done { counts, files: files.len(), transcripts, bytes, warning })
}

fn sha256_of(text: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}
