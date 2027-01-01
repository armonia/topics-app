//! `primary switch`, run on the current primary (`primary-switch-run.ts` and the
//! transport of `primary-switch-trigger.ts`). The order is the guarantee:
//!
//! 1. drain: no new card starts; the work in flight finishes, or is parked back
//!    in the queue once the wait is over;
//! 2. fence: from here every write is refused, so a write made during the drain
//!    is in the copy and a write after it is never accepted and then lost;
//! 3. snapshot, `integrity_check`, row counts equal to the live database's;
//! 4. ship the database, the state files and the transcripts;
//! 5. the `sent` marker goes to disk, THEN the commit leaves;
//! 6. accepted: wait, still fenced, until the receiver says it is the primary. A
//!    restore that failed there is dropped and this server stays the primary;
//! 7. confirmed: record the new primary at epoch+1, mark `pending-set-aside` and
//!    restart; the boot sets the database aside.
//!
//! A refusal before the commit, or an explicit no to it, undoes everything. A
//! commit whose answer never came is NOT undone: the other computer may already
//! be the primary, and two primaries is worse than a stopped one. That case is
//! `uncertain`: fenced across restarts until a person reclaims.

use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_core::{js, off_the_loop};

use super::fence::Fence;
use super::fsx::{self, remove_all};
use super::markers::{write_retired, RetiredPhase, RetiredState, RETIRED_FILE};
use super::order::Order;
use super::switch::{
    count_rows, sha256_file, snapshot_database, BundleSource, RowCounts, Switch, SwitchDirs, DB_NAME, OUTGOING_DIR,
};
use crate::nodes::client::NODE_SESSION_COOKIE;
use crate::nodes::transport::{FetchRequest, FetchResponse, Transport};

pub const SWITCH_REASON: &str = "primary switch";
/// A card note the person reads on the board.
pub const PARK_NOTE: &str = "Passaggio del principale in corso: la card riparte da capo sul nuovo principale."; // allow-italian

pub const INCOMING_PATH: &str = "/api/nodes/primary/incoming";
pub const HAVE_PATH: &str = "/api/nodes/primary/have";
pub const COMMIT_PATH: &str = "/api/nodes/primary/commit";
pub const CONFIRM_PATH: &str = "/api/nodes/primary/confirm";
pub const CONFIRM_HEADER: &str = "x-topics-switch-confirm";

const UPLOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const COMMIT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const CONFIRM_CALL_TIMEOUT: Duration = Duration::from_secs(10);

/// A card turn, a chat stream or a scheduled job run: what a drain waits for or parks.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Work {
    pub task_id: Option<String>,
    pub scheduled_job_id: Option<String>,
    pub session_key: String,
}

/// What the drain asks of the rest of the server.
pub trait SwitchServer: Send + Sync {
    fn drain(&self, reason: &str);
    fn undrain(&self, reason: &str);
    /// An error means the work in flight cannot be told: the switch stops there.
    fn still_working(&self) -> Result<Vec<Work>, String>;
    /// Stops one piece of work for good; a card goes back to the queue with the note.
    fn park<'a>(&'a self, work: &'a Work, note: &'a str) -> impl Future<Output = Result<(), String>> + Send + 'a;
}

/// The target, as the machines table knows it.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Target {
    pub id: String,
    pub hostname: String,
    pub name: String,
}

pub struct Timings {
    pub drain: Duration,
    /// The receiver copies every attachment before it opens the database.
    pub confirm: Duration,
    pub poll: Duration,
    pub chunk: usize,
}

impl Default for Timings {
    fn default() -> Self {
        Self { drain: Duration::from_secs(15 * 60), confirm: Duration::from_secs(30 * 60), poll: Duration::from_secs(2), chunk: 32 * 1024 * 1024 }
    }
}

pub struct SwitchRun<S, T> {
    /// The person's signed request: it travels with the commit.
    pub order: Option<Order>,
    pub server: S,
    pub transport: T,
    pub fence: Arc<Fence>,
    pub switch: Switch,
    /// The live database file.
    pub database: PathBuf,
    pub dirs: SwitchDirs,
    pub projects_dir: PathBuf,
    pub home: String,
    pub target: Target,
    pub base_url: String,
    pub token: String,
    pub user_agent: String,
    pub timings: Timings,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Switched,
    /// Nothing changed.
    Refused,
    /// Fenced: the other computer is checked before anything else.
    Uncertain,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchReport {
    pub target: Target,
    pub parked: Vec<String>,
    pub ok: bool,
    pub outcome: Outcome,
    pub step: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lookup_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counts: Option<RowCounts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcripts: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
}

/// The bundle carries the whole database, node tokens and the licence: it leaves
/// over `https:`, or plain `http:` to this computer's loopback (an ssh tunnel).
pub fn encrypted_channel_error(base_url: &str) -> Option<String> {
    let Ok(url) = url::Url::parse(base_url) else { return Some("the node address is not a URL".into()) };
    if url.scheme() == "https" {
        return None;
    }
    let host = url.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']');
    if url.scheme() == "http" && matches!(host, "127.0.0.1" | "::1" | "localhost") {
        return None;
    }
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!(
        "the node is reached over {}://{}{port}, which is not encrypted: pair it over https or an ssh tunnel to 127.0.0.1",
        url.scheme(),
        url.host_str().unwrap_or("")
    ))
}

enum CommitAnswer {
    Accepted(Value),
    /// An explicit no: safe to undo.
    Refused(String),
    Unknown(String),
}

enum ConfirmAnswer {
    Restored(Option<String>),
    Failed(String),
    Waiting,
}

struct Bundle {
    counts: RowCounts,
    sources: Vec<BundleSource>,
    files: Vec<Value>,
    bytes: u64,
    transcripts: usize,
}

struct Progress {
    step: &'static str,
    fenced: bool,
    epoch: i64,
    parked: Vec<String>,
    counts: Option<RowCounts>,
    lookup_note: Option<String>,
}

fn said(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn body_of(response: &FetchResponse) -> Value {
    response.body.as_ref().ok().and_then(|b| serde_json::from_slice(b).ok()).unwrap_or(Value::Null)
}

fn succeeded(response: &FetchResponse) -> bool {
    (200..300).contains(&response.status)
}

fn open_database(path: &Path) -> Result<Connection, String> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(said)?;
    db.busy_timeout(Duration::from_secs(10)).map_err(said)?;
    Ok(db)
}

impl<S: SwitchServer, T: Transport> SwitchRun<S, T> {
    fn report(&self, p: &Progress, outcome: Outcome, error: Option<String>) -> SwitchReport {
        SwitchReport {
            target: self.target.clone(),
            parked: p.parked.clone(),
            ok: outcome == Outcome::Switched,
            outcome,
            step: p.step,
            error,
            warning: None,
            lookup_note: None,
            epoch: (p.epoch > 0).then_some(p.epoch),
            counts: p.counts,
            files: None,
            transcripts: None,
            bytes: None,
        }
    }

    fn marker(&self, p: &Progress, phase: RetiredPhase) -> RetiredState {
        RetiredState { epoch: p.epoch, to_machine_id: self.target.id.clone(), to_name: Some(self.target.name.clone()), at: fsx::now_iso(), phase }
    }

    fn outgoing(&self) -> PathBuf {
        self.dirs.state_dir.join(OUTGOING_DIR)
    }

    fn log(&self, line: &str) {
        eprintln!("[primary] switch to {}{line}", self.target.name);
    }

    fn undo(&self, p: &Progress, error: String) -> SwitchReport {
        if let Err(error) = remove_all(&self.fence.app_data_dir().join(RETIRED_FILE)) {
            self.log(&format!(": the retired marker could not be removed: {error}"));
        }
        if p.fenced {
            self.fence.set(None);
        }
        self.server.undrain(SWITCH_REASON);
        let _ = remove_all(&self.outgoing());
        self.log(&format!(" refused at {}: {error}; this server stays the primary", p.step));
        let mut report = self.report(p, Outcome::Refused, Some(error));
        report.counts = None;
        report
    }

    /// The commit may have been taken: fence, record it, give up the role. Each
    /// piece is tried on its own so one failure does not skip the others.
    fn uncertain(&self, p: &Progress, error: String) -> SwitchReport {
        let state = self.marker(p, RetiredPhase::Uncertain);
        self.fence.set(Some(state.clone()));
        if let Err(error) = write_retired(self.fence.app_data_dir(), &state) {
            self.log(&format!(": could not record the uncertain marker: {error}"));
        }
        if let Err(error) = self.fence.role().adopt(&self.target.id, p.epoch) {
            self.log(&format!(": could not record the uncertain role: {error}"));
        }
        let _ = remove_all(&self.outgoing());
        self.log(&format!(
            " at {}: {error}; this server stays fenced and is no longer the primary until the other computer is checked",
            p.step
        ));
        self.report(p, Outcome::Uncertain, Some(error))
    }

    pub async fn run(&self) -> SwitchReport {
        let mut p = Progress { step: "check", fenced: false, epoch: 0, parked: Vec::new(), counts: None, lookup_note: None };
        let role = self.fence.role();
        if !role.is_primary() {
            return self.report(&p, Outcome::Refused, Some("this server is not the primary".into()));
        }
        if self.target.id == role.local_machine_id() {
            return self.report(&p, Outcome::Refused, Some("the target is this computer".into()));
        }
        p.epoch = role.epoch() + 1;
        match self.drive(&mut p).await {
            Ok(report) => report,
            // Before the commit was sent nothing left this computer for good: undo. During or after it, do not guess.
            Err(error) if matches!(p.step, "commit" | "confirm" | "abandon" | "retire") => self.uncertain(&p, error),
            Err(error) => self.undo(&p, error),
        }
    }

    async fn drive(&self, p: &mut Progress) -> Result<SwitchReport, String> {
        p.step = "drain";
        self.server.drain(SWITCH_REASON);
        self.log(&format!(" ({}) at epoch {}: drain started", self.target.id, p.epoch));
        let deadline = Instant::now() + self.timings.drain;
        while !self.server.still_working()?.is_empty() && Instant::now() < deadline {
            tokio::time::sleep(self.timings.poll).await;
        }
        p.step = "park";
        for work in self.server.still_working()? {
            self.server.park(&work, PARK_NOTE).await?;
            p.parked.push(work.task_id.clone().unwrap_or_else(|| work.session_key.clone()));
        }

        // The fence BEFORE the copy: writes run on other threads here, and one that
        // landed between the two would be accepted and then lost.
        p.step = "fence";
        self.fence.set(Some(self.marker(p, RetiredPhase::Fencing)));
        p.fenced = true;
        let bundle = off_the_loop(|| self.bundle(p))?;
        p.counts = Some(bundle.counts);

        // Only the hash travels; the secret stays here and asks how the restore went.
        let mut random = [0u8; 32];
        getrandom::fill(&mut random).map_err(said)?;
        let secret: String = random.iter().map(|b| format!("{b:02x}")).collect();
        let hash = {
            use sha2::{Digest, Sha256};
            Sha256::digest(secret.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        let manifest = json!({
            "version": 1, "epoch": p.epoch, "toMachineId": self.target.id, "toHostname": self.target.hostname,
            "fromMachineId": self.fence.role().local_machine_id(), "createdAt": fsx::now_iso(),
            "counts": bundle.counts, "files": bundle.files, "confirmSha256": hash, "proof": self.order,
        });

        p.step = "upload";
        let skip = self.already_there(p, &bundle.files).await;
        for source in &bundle.sources {
            // The database is never skipped: its first chunk is what clears the staging folder.
            if source.name == DB_NAME || !skip.contains(&source.name) {
                self.ship(source).await?;
            }
        }

        p.step = "seal";
        // On disk BEFORE the commit leaves: from here a crash, a lost answer or a restart boots fenced.
        let sent = self.marker(p, RetiredPhase::Sent);
        write_retired(self.fence.app_data_dir(), &sent).map_err(said)?;
        self.fence.set(Some(sent));

        p.step = "commit";
        match self.commit(&manifest).await {
            CommitAnswer::Refused(error) => return Ok(self.undo(p, error)),
            CommitAnswer::Unknown(error) => return Ok(self.uncertain(p, format!("the commit got no answer ({error})"))),
            CommitAnswer::Accepted(theirs) => {
                let ours = serde_json::to_value(bundle.counts).map_err(said)?;
                if ["tasks", "messages", "topics"].iter().any(|t| theirs[t].as_i64() != ours[t].as_i64()) {
                    let error = format!("the new primary reports {}, the copy {}", js::stringify(&theirs), js::stringify(&ours));
                    return Ok(self.uncertain(p, error));
                }
            }
        }

        // Accepted is not restored: the receiver restarts and copies the files first.
        p.step = "confirm";
        let confirm_by = Instant::now() + self.timings.confirm;
        let warning = loop {
            match self.confirm(&secret).await {
                ConfirmAnswer::Restored(warning) => break warning,
                ConfirmAnswer::Failed(error) => {
                    p.step = "abandon";
                    if !self.abandon(&secret).await {
                        let error = format!("the new primary could not restore ({error}) and did not drop the copy");
                        return Ok(self.uncertain(p, error));
                    }
                    return Ok(self.undo(p, format!("the new primary could not restore: {error}")));
                }
                ConfirmAnswer::Waiting => {}
            }
            if Instant::now() >= confirm_by {
                return Ok(self.uncertain(p, "the new primary did not confirm the restore in time".into()));
            }
            tokio::time::sleep(self.timings.poll).await;
        };

        p.step = "retire";
        // The marker before the role: a crash in between still boots fenced and sets the database aside.
        let retired = self.marker(p, RetiredPhase::PendingSetAside);
        write_retired(self.fence.app_data_dir(), &retired).map_err(said)?;
        self.fence.set(Some(retired));
        self.fence.role().adopt(&self.target.id, p.epoch)?;
        if let Some(order) = &self.order {
            self.fence.role().record_order(order);
        }
        let _ = remove_all(&self.outgoing());
        self.log(&format!(
            ": handed over at epoch {}, {} transcript files; restarting to set this database aside",
            p.epoch, bundle.transcripts
        ));
        if let Some(warning) = &warning {
            self.log(&format!(": the new primary needs a hand: {warning}"));
        }
        self.fence.host().restart_server();
        let mut report = self.report(p, Outcome::Switched, None);
        report.files = Some(bundle.files.len());
        report.transcripts = Some(bundle.transcripts);
        report.bytes = Some(bundle.bytes);
        report.warning = warning;
        report.lookup_note = p.lookup_note.clone();
        Ok(report)
    }

    /// The copy of the database and every file that travels with it.
    fn bundle(&self, p: &mut Progress) -> Result<Bundle, String> {
        let db = open_database(&self.database)?;
        // A barrier: it is granted once no write is in flight, and every later one is refused.
        db.execute_batch("BEGIN IMMEDIATE; ROLLBACK").map_err(said)?;
        p.step = "snapshot";
        let copy = self.outgoing().join(DB_NAME);
        let counts = snapshot_database(&db, &copy)?;
        let live = count_rows(&db)?;
        if counts != live {
            return Err(format!("the copy counts {counts:?}, the live DB {live:?}"));
        }
        p.step = "bundle";
        let transcripts = self.switch.collect_transcripts(&db, &self.projects_dir)?;
        let attachments = self.switch.collect_attachment_files(&self.dirs, &transcripts, Some(&db), &self.home)?;
        let state = self.switch.collect_state_files(&self.dirs)?;
        let transcript_count = transcripts.len();
        let mut sources = vec![BundleSource { name: DB_NAME.into(), source: copy }];
        sources.extend(state);
        sources.extend(transcripts);
        sources.extend(attachments);
        let mut files = Vec::with_capacity(sources.len());
        let mut bytes = 0;
        for source in &sources {
            let meta = std::fs::metadata(&source.source).map_err(said)?;
            let mtime = meta.modified().map_err(said)?.duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0);
            bytes += meta.len();
            let sha256 = sha256_file(&source.source).map_err(said)?;
            files.push(json!({ "name": source.name, "size": meta.len(), "sha256": sha256, "mtimeMs": mtime }));
        }
        Ok(Bundle { counts, sources, files, bytes, transcripts: transcript_count })
    }

    /// The identity and epoch headers of every call to a node.
    async fn call(&self, method: &'static str, path: &str, content_type: &str, body: Vec<u8>, timeout: Duration) -> Result<FetchResponse, String> {
        let mut headers = vec![
            ("User-Agent".to_string(), self.user_agent.clone()),
            ("Cookie".to_string(), format!("{NODE_SESSION_COOKIE}={}", self.token)),
            ("content-type".to_string(), content_type.to_string()),
        ];
        headers.extend(self.fence.role().outgoing_headers().into_iter().map(|(n, v)| (n.to_string(), v)));
        let request = FetchRequest { method, url: format!("{}{path}", self.base_url), headers, body: Some(body), timeout };
        self.transport.fetch(request).await
    }

    /// Which files the receiver holds already; any failure ships everything again, and says why.
    async fn already_there(&self, p: &mut Progress, files: &[Value]) -> HashSet<String> {
        let mut have = HashSet::new();
        for batch in files.chunks(500) {
            let body = js::stringify(&json!({ "files": batch })).into_bytes();
            let note = match self.call("POST", HAVE_PATH, "application/json", body, COMMIT_TIMEOUT).await {
                Ok(response) if succeeded(&response) => {
                    let names = body_of(&response)["have"].as_array().cloned().unwrap_or_default();
                    have.extend(names.iter().filter_map(|n| n.as_str().map(str::to_string)));
                    continue;
                }
                Ok(response) => format!("the receiver refused the lookup of pre-copied files (HTTP {}); every file ships again", response.status),
                Err(error) => format!("the lookup of pre-copied files failed ({error}); every file ships again"),
            };
            self.log(&format!(": {note}"));
            p.lookup_note = Some(note);
            return HashSet::new();
        }
        have
    }

    async fn ship(&self, source: &BundleSource) -> Result<(), String> {
        use std::io::{Read, Seek};
        let size = std::fs::metadata(&source.source).map_err(said)?.len();
        let name = url::form_urlencoded::byte_serialize(source.name.as_bytes()).collect::<String>().replace('+', "%20");
        let mut offset = 0u64;
        // An empty file still has to exist on the other side.
        loop {
            let bytes = off_the_loop(|| -> std::io::Result<Vec<u8>> {
                let mut file = std::fs::File::open(&source.source)?;
                file.seek(std::io::SeekFrom::Start(offset))?;
                let mut bytes = Vec::new();
                file.take((size - offset).min(self.timings.chunk as u64)).read_to_end(&mut bytes)?;
                Ok(bytes)
            })
            .map_err(said)?;
            let sent = bytes.len() as u64;
            let path = format!("{INCOMING_PATH}?name={name}&offset={offset}");
            let response = self.call("PUT", &path, "application/octet-stream", bytes, UPLOAD_TIMEOUT).await?;
            if !succeeded(&response) {
                let text = response.body.as_ref().map(|b| String::from_utf8_lossy(b).chars().take(200).collect::<String>()).unwrap_or_default();
                return Err(format!("upload of {} at {offset}: HTTP {} {text}", source.name, response.status));
            }
            offset += sent;
            if offset >= size || sent == 0 {
                return Ok(());
            }
        }
    }

    async fn commit(&self, manifest: &Value) -> CommitAnswer {
        let body = js::stringify(manifest).into_bytes();
        let response = match self.call("POST", COMMIT_PATH, "application/json", body, COMMIT_TIMEOUT).await {
            Ok(response) => response,
            Err(error) => return CommitAnswer::Unknown(error),
        };
        let answer = body_of(&response);
        if succeeded(&response) && answer["counts"].is_object() {
            return CommitAnswer::Accepted(answer["counts"].clone());
        }
        // An explicit refusal names its code; anything else (5xx, a proxy page) is not a no.
        match answer["code"].as_str() {
            Some(code) if (400..500).contains(&response.status) => {
                let error = answer["error"].as_str().map_or_else(|| format!("HTTP {}", response.status), str::to_string);
                CommitAnswer::Refused(format!("{code}: {error}"))
            }
            _ => CommitAnswer::Unknown(format!("HTTP {}", response.status)),
        }
    }

    /// No device credential: after the restore the receiver runs on our database,
    /// so the secret of the commit is the proof.
    async fn confirm_call(&self, method: &'static str, secret: &str) -> Result<FetchResponse, String> {
        let headers = vec![("User-Agent".to_string(), self.user_agent.clone()), (CONFIRM_HEADER.to_string(), secret.to_string())];
        let request = FetchRequest { method, url: format!("{}{CONFIRM_PATH}", self.base_url), headers, body: None, timeout: CONFIRM_CALL_TIMEOUT };
        self.transport.fetch(request).await
    }

    async fn confirm(&self, secret: &str) -> ConfirmAnswer {
        // Restarting, or not listening yet: asked again at the next poll.
        let Ok(response) = self.confirm_call("GET", secret).await else { return ConfirmAnswer::Waiting };
        let body = body_of(&response);
        if !succeeded(&response) {
            return ConfirmAnswer::Waiting;
        }
        match body["state"].as_str() {
            Some("restored") if body["primary"] == Value::Bool(true) => ConfirmAnswer::Restored(body["warning"].as_str().map(str::to_string)),
            Some("failed") => ConfirmAnswer::Failed(body["error"].as_str().unwrap_or("the restore failed").to_string()),
            _ => ConfirmAnswer::Waiting,
        }
    }

    async fn abandon(&self, secret: &str) -> bool {
        self.confirm_call("POST", secret).await.is_ok_and(|r| succeeded(&r))
    }
}
