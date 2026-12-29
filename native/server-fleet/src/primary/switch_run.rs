//! `primary switch <machine>`, run on the current primary
//! (`services/primary-switch-run.ts`). The order is the guarantee: drain, park,
//! fence, snapshot, ship, the `sent` marker on disk, commit, confirm, retire. A
//! refusal before the commit (or an explicit no to it) undoes everything; a
//! commit whose answer never came is NOT undone: two primaries is the one
//! outcome worse than a stopped one.

use std::collections::HashSet;
use std::future::Future;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_core::js;
use topics_server_core::rusqlite::{Connection, OpenFlags};

use super::fsx::{self, remove_all};
use super::holder::random_uuid;
use super::markers::{write_retired, RetiredPhase, RetiredState, RETIRED_FILE};
use super::role::PrimaryRole;
use super::switch::{count_rows, sha256_file, snapshot_database, BundleSource, RowCounts, Switch, SwitchDirs, DB_NAME, OUTGOING_DIR};

pub const SWITCH_REASON: &str = "primary switch";
pub const PARK_NOTE: &str = "Passaggio del principale in corso: la card riparte da capo sul nuovo principale."; // allow-italian: a card note the person reads on the board

const DEFAULT_DRAIN: Duration = Duration::from_secs(15 * 60);
/// The receiver copies every attachment before it opens the DB: gigabytes take minutes.
const DEFAULT_CONFIRM: Duration = Duration::from_secs(30 * 60);
const DEFAULT_CHUNK: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct SwitchTarget {
    pub id: String,
    pub hostname: String,
    pub name: String,
}

/// A card turn, a chat stream or a scheduled job run.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WorkInFlight {
    pub task_id: Option<String>,
    pub scheduled_job_id: Option<String>,
    pub session_key: String,
}

/// What the receiver said to the commit. `Refused` is an explicit no: safe to undo.
#[derive(Debug, Clone)]
pub enum CommitAnswer {
    Accepted(Value),
    Refused { code: String, error: String },
    Unknown(String),
}

/// The restore on the receiver, asked with the commit's one-time secret.
#[derive(Debug, Clone)]
pub enum ConfirmAnswer {
    Restored { warning: Option<String> },
    Failed(String),
    Waiting,
}

/// What the switch asks of this server and of the receiver.
pub trait SwitchPorts: Send + Sync {
    fn drain(&self, reason: &str) -> impl Future<Output = ()> + Send;
    fn undrain(&self, reason: &str) -> impl Future<Output = ()> + Send;
    /// `Err` when somebody cannot be asked: unknown is never "nobody".
    fn still_working(&self) -> impl Future<Output = Result<Vec<WorkInFlight>, String>> + Send;
    /// Stops one piece of work for good: a card goes back to the queue with the note.
    fn park(&self, work: &WorkInFlight, note: &str) -> impl Future<Output = Result<(), String>> + Send;
    /// The client write fence; `Err` when it could not be raised.
    fn set_fence(&self, retired: Option<RetiredState>) -> Result<(), String>;
    fn upload(&self, name: &str, offset: u64, bytes: Vec<u8>) -> impl Future<Output = Result<(), String>> + Send;
    fn commit(&self, manifest: &Value) -> impl Future<Output = CommitAnswer> + Send;
    /// Names the receiver already holds, and why when it could not say.
    fn already_there(&self, files: &[Value]) -> impl Future<Output = (Vec<String>, Option<String>)> + Send;
    fn confirm(&self, secret: &str) -> impl Future<Output = ConfirmAnswer> + Send;
    /// Tells the receiver to drop a restore that failed; true once it did.
    fn abandon(&self, secret: &str) -> impl Future<Output = bool> + Send;
    fn restart_self(&self);
}

pub struct PrimarySwitch {
    pub switch: Arc<Switch>,
    /// The live DB file.
    pub db_path: PathBuf,
    pub dirs: SwitchDirs,
    pub projects_dir: PathBuf,
    pub home: String,
    pub role: Arc<PrimaryRole>,
    pub local_machine_id: String,
    pub target: SwitchTarget,
    pub drain_timeout: Duration,
    /// How long the receiver has to restore before the switch is `uncertain`.
    pub confirm_timeout: Duration,
    pub poll: Duration,
    pub chunk_bytes: usize,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
}

/// `refused`: nothing changed. `uncertain`: fenced, check the other computer.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchReport {
    pub ok: bool,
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
    pub target: Value,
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

/// Where a run is, for the failure that stops it.
struct Run {
    step: &'static str,
    epoch: i64,
    fenced: bool,
    parked: Vec<String>,
    lookup_note: Option<String>,
}

/// How a run ends without a switch.
enum Stop {
    /// Something failed: undone, unless the commit may have left.
    Failed(String),
    /// An explicit no, or a copy the receiver dropped.
    Undo(String),
    Uncertain(String, Option<RowCounts>),
}

impl From<String> for Stop {
    fn from(error: String) -> Self {
        Stop::Failed(error)
    }
}

fn said(error: impl std::fmt::Display) -> String {
    error.to_string()
}

struct Done {
    counts: RowCounts,
    warning: Option<String>,
    files: usize,
    transcripts: usize,
    bytes: u64,
}

struct Bundle {
    sources: Vec<BundleSource>,
    files: Vec<Value>,
    transcripts: usize,
    bytes: u64,
}

impl PrimarySwitch {
    pub fn new(
        switch: Arc<Switch>,
        db_path: PathBuf,
        dirs: SwitchDirs,
        role: Arc<PrimaryRole>,
        local_machine_id: String,
        target: SwitchTarget,
    ) -> Self {
        let home = topics_server_core::dirs::home();
        Self {
            switch,
            db_path,
            dirs,
            projects_dir: home.join(".claude").join("projects"),
            home: home.to_string_lossy().into_owned(),
            role,
            local_machine_id,
            target,
            drain_timeout: DEFAULT_DRAIN,
            confirm_timeout: DEFAULT_CONFIRM,
            poll: Duration::from_secs(2),
            chunk_bytes: DEFAULT_CHUNK,
            log: Box::new(|line| eprintln!("{line}")),
        }
    }

    fn report(&self, run: &Run, ok: bool, outcome: &'static str, error: Option<String>) -> SwitchReport {
        SwitchReport {
            ok,
            outcome,
            step: run.step,
            error,
            epoch: (run.step != "check").then_some(run.epoch),
            target: json!({ "id": self.target.id, "hostname": self.target.hostname, "name": self.target.name }),
            parked: run.parked.clone(),
            ..Default::default()
        }
    }

    fn marker(&self, epoch: i64, phase: RetiredPhase) -> RetiredState {
        RetiredState { epoch, to_machine_id: self.target.id.clone(), to_name: Some(self.target.name.clone()), at: fsx::now_iso(), phase }
    }

    pub async fn run(&self, ports: &impl SwitchPorts) -> SwitchReport {
        let mut run = Run { step: "check", epoch: 0, fenced: false, parked: Vec::new(), lookup_note: None };
        if !self.role.is_primary() {
            return self.report(&run, false, "refused", Some("this server is not the primary".into()));
        }
        if self.target.id == self.local_machine_id {
            return self.report(&run, false, "refused", Some("the target is this computer".into()));
        }
        run.epoch = self.role.epoch() + 1;
        run.step = "drain";
        let outgoing = self.dirs.state_dir.join(OUTGOING_DIR);
        match self.steps(ports, &mut run, &outgoing).await {
            Ok(done) => {
                let mut report = self.report(&run, true, "switched", None);
                report.counts = Some(done.counts);
                report.warning = done.warning;
                report.files = Some(done.files);
                report.transcripts = Some(done.transcripts);
                report.bytes = Some(done.bytes);
                report.lookup_note = run.lookup_note.take();
                report
            }
            Err(stop) => {
                // During or after the commit nothing is guessed.
                let stop = match stop {
                    Stop::Failed(error) if matches!(run.step, "commit" | "confirm" | "abandon" | "retire") => Stop::Uncertain(error, None),
                    other => other,
                };
                match stop {
                    Stop::Failed(error) | Stop::Undo(error) => self.undo(ports, &run, &outgoing, error).await,
                    Stop::Uncertain(error, counts) => self.uncertain(ports, &run, &outgoing, error, counts),
                }
            }
        }
    }

    async fn undo(&self, ports: &impl SwitchPorts, run: &Run, outgoing: &Path, error: String) -> SwitchReport {
        let _ = remove_all(&self.dirs.app_data_dir.join(RETIRED_FILE));
        if run.fenced {
            let _ = ports.set_fence(None);
        }
        ports.undrain(SWITCH_REASON).await;
        let _ = remove_all(outgoing);
        (self.log)(&format!("[primary] switch to {} refused at {}: {error}; this server stays the primary", self.target.name, run.step));
        self.report(run, false, "refused", Some(error))
    }

    /// The commit may have been taken: record it, give up the role, keep the
    /// fence. Each piece is tried on its own.
    fn uncertain(&self, ports: &impl SwitchPorts, run: &Run, outgoing: &Path, error: String, counts: Option<RowCounts>) -> SwitchReport {
        let state = self.marker(run.epoch, RetiredPhase::Uncertain);
        let _ = ports.set_fence(Some(state.clone()));
        let name = &self.target.name;
        let attempts: [(&str, Result<(), String>); 3] = [
            ("marker", write_retired(&self.dirs.app_data_dir, &state).map_err(said)),
            ("role", self.role.adopt(&self.target.id, run.epoch).map(drop)),
            ("outgoing", remove_all(outgoing).map_err(said)),
        ];
        for (what, attempt) in attempts {
            if let Err(failed) = attempt {
                (self.log)(&format!("[primary] switch to {name}: could not record the uncertain {what}: {failed}"));
            }
        }
        (self.log)(&format!(
            "[primary] switch to {name} at {}: {error}; this server stays fenced and is no longer the primary until the other computer is checked",
            run.step
        ));
        let mut report = self.report(run, false, "uncertain", Some(error));
        report.counts = counts;
        report
    }

    async fn steps(&self, ports: &impl SwitchPorts, run: &mut Run, outgoing: &Path) -> Result<Done, Stop> {
        let name = &self.target.name;
        ports.drain(SWITCH_REASON).await;
        (self.log)(&format!("[primary] switch to {name} ({}) at epoch {}: drain started", self.target.id, run.epoch));
        let started = Instant::now();
        while !ports.still_working().await?.is_empty() && started.elapsed() < self.drain_timeout {
            tokio::time::sleep(self.poll).await;
        }
        run.step = "park";
        for work in ports.still_working().await? {
            ports.park(&work, PARK_NOTE).await?;
            run.parked.push(work.task_id.clone().unwrap_or(work.session_key));
        }

        // Fence, then snapshot: other threads of this server write while the copy
        // is taken, and the copy has a handle of its own to read with.
        run.step = "fence";
        run.fenced = true;
        ports.set_fence(Some(self.marker(run.epoch, RetiredPhase::Fencing)))?;
        run.step = "snapshot";
        let db_copy = outgoing.join(DB_NAME);
        let (counts, bundle) = self.bundle(run, &db_copy)?;
        let secret = format!("{}{}", random_uuid(), random_uuid()).replace('-', "");
        let manifest = json!({
            "version": 1, "epoch": run.epoch, "toMachineId": self.target.id, "toHostname": self.target.hostname,
            "fromMachineId": self.local_machine_id, "createdAt": fsx::now_iso(), "counts": counts, "files": bundle.files,
            // Only its hash travels.
            "confirmSha256": Sha256::digest(secret.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>(),
        });

        run.step = "upload";
        let (have, note) = ports.already_there(&bundle.files).await;
        if let Some(note) = note {
            (self.log)(&format!("[primary] switch to {name}: {note}"));
            run.lookup_note = Some(note);
        }
        let have: HashSet<String> = have.into_iter().collect();
        for source in &bundle.sources {
            // The DB is never skipped: its first chunk is what clears the staging folder.
            if source.name == DB_NAME || !have.contains(&source.name) {
                self.ship(ports, &source.name, &source.source).await?;
            }
        }

        run.step = "seal";
        // On disk BEFORE the commit leaves: from here a crash boots fenced and as a secondary.
        let sent = self.marker(run.epoch, RetiredPhase::Sent);
        write_retired(&self.dirs.app_data_dir, &sent).map_err(said)?;
        ports.set_fence(Some(sent))?;

        run.step = "commit";
        match ports.commit(&manifest).await {
            CommitAnswer::Refused { code, error } => return Err(Stop::Undo(format!("{code}: {error}"))),
            CommitAnswer::Unknown(error) => return Err(Stop::Uncertain(format!("the commit got no answer ({error})"), Some(counts))),
            CommitAnswer::Accepted(theirs) => {
                let ours = serde_json::to_value(counts).map_err(said)?;
                if ["tasks", "messages", "topics"].iter().any(|t| theirs[*t].as_i64() != ours[*t].as_i64()) {
                    let error = format!("the new primary reports {}, the copy {}", js::stringify(&theirs), js::stringify(&ours));
                    return Err(Stop::Uncertain(error, Some(counts)));
                }
            }
        }

        // Accepted is not restored: this server stays fenced until the receiver says it IS the primary.
        run.step = "confirm";
        let asked = Instant::now();
        let warning = loop {
            match ports.confirm(&secret).await {
                ConfirmAnswer::Restored { warning } => break warning,
                ConfirmAnswer::Failed(error) => {
                    run.step = "abandon";
                    if !ports.abandon(&secret).await {
                        let error = format!("the new primary could not restore ({error}) and did not drop the copy");
                        return Err(Stop::Uncertain(error, Some(counts)));
                    }
                    return Err(Stop::Undo(format!("the new primary could not restore: {error}")));
                }
                ConfirmAnswer::Waiting => {}
            }
            if asked.elapsed() >= self.confirm_timeout {
                return Err(Stop::Uncertain("the new primary did not confirm the restore in time".into(), Some(counts)));
            }
            tokio::time::sleep(self.poll).await;
        };

        run.step = "retire";
        // The retired marker before the role: a crash in between still boots fenced.
        let retired = self.marker(run.epoch, RetiredPhase::PendingSetAside);
        write_retired(&self.dirs.app_data_dir, &retired).map_err(said)?;
        ports.set_fence(Some(retired))?;
        self.role.adopt(&self.target.id, run.epoch)?;
        remove_all(outgoing).map_err(said)?;
        (self.log)(&format!(
            "[primary] handed over to {name} at epoch {}: {}, {} transcript files; restarting to set this DB aside",
            run.epoch,
            js::stringify(&json!(counts)),
            bundle.transcripts
        ));
        if let Some(warning) = &warning {
            (self.log)(&format!("[primary] the new primary {name} needs a hand: {warning}"));
        }
        ports.restart_self();
        Ok(Done { counts, warning, files: bundle.files.len(), transcripts: bundle.transcripts, bytes: bundle.bytes })
    }

    /// The snapshot, checked against the live DB, and everything that ships with it.
    fn bundle(&self, run: &mut Run, db_copy: &Path) -> Result<(RowCounts, Bundle), String> {
        let db = Connection::open_with_flags(&self.db_path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(said)?;
        db.busy_timeout(Duration::from_secs(10)).map_err(said)?;
        let counts = snapshot_database(&db, db_copy)?;
        let live = count_rows(&db)?;
        if counts != live {
            return Err(format!("the copy counts {}, the live DB {}", js::stringify(&json!(counts)), js::stringify(&json!(live))));
        }
        run.step = "bundle";
        let transcripts = self.switch.collect_transcripts(&db, &self.projects_dir)?;
        let attachments = self.switch.collect_attachment_files(&self.dirs, &transcripts, Some(&db), &self.home)?;
        let mut sources = vec![BundleSource { name: DB_NAME.into(), source: db_copy.to_path_buf() }];
        sources.extend(self.switch.collect_state_files(&self.dirs)?);
        let transcript_count = transcripts.len();
        sources.extend(transcripts);
        sources.extend(attachments);
        let mut files = Vec::new();
        let mut bytes = 0;
        for s in &sources {
            let meta = std::fs::metadata(&s.source).map_err(said)?;
            bytes += meta.len();
            let mtime = meta.modified().map_err(said)?.duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0);
            files.push(json!({ "name": s.name, "size": meta.len(), "sha256": sha256_file(&s.source).map_err(said)?, "mtimeMs": mtime }));
        }
        Ok((counts, Bundle { sources, files, transcripts: transcript_count, bytes }))
    }

    async fn ship(&self, ports: &impl SwitchPorts, name: &str, source: &Path) -> Result<(), String> {
        let size = std::fs::metadata(source).map_err(said)?.len();
        // An empty file still has to exist on the other side.
        if size == 0 {
            return ports.upload(name, 0, Vec::new()).await;
        }
        let mut offset = 0;
        while offset < size {
            let mut file = std::fs::File::open(source).map_err(said)?;
            file.seek(SeekFrom::Start(offset)).map_err(said)?;
            let mut bytes = Vec::new();
            file.take((self.chunk_bytes as u64).min(size - offset)).read_to_end(&mut bytes).map_err(said)?;
            let read = bytes.len() as u64;
            if read == 0 {
                return Err(format!("{name} shrank while it was shipped"));
            }
            ports.upload(name, offset, bytes).await?;
            offset += read;
        }
        Ok(())
    }
}
