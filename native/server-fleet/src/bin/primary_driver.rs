//! Parity driver of the `primary` area: one JSON request per line on stdin, one
//! answer per line on stdout. `parity/primary.test.ts` asks Bun the same.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_fleet::api::primary::PrimaryHoldNode;
use topics_server_fleet::ports::primary::{Host, InstanceEntry, InstanceFiles, Secrets};
use topics_server_fleet::primary::boot_hold::{self, BootHold, HoldDeps};
use topics_server_fleet::primary::clocks::ElapsedClocks;
use topics_server_fleet::primary::fence::{Fence, Refusal};
use topics_server_fleet::primary::lease::{LeaseDeps, PrimaryLease};
use topics_server_fleet::primary::replaced::{retire_on_stale_answer, ReplacedDeps};
use topics_server_fleet::primary::replica::{replica_watching, run_replica_command, ReplicaCommands};
use topics_server_fleet::primary::role::{PairingClaim, PrimaryRole, RoleDeps};
use topics_server_fleet::primary::store::{self, LeaseObject, LeaseRead, LeaseStore, LeaseWrite, StoreFuture, WriteCondition};
use topics_server_fleet::primary::switch::{self, CommitLocal, CommitVerdict, PendingChange, ReceiveChecks, Switch, SwitchDirs};
use topics_server_fleet::primary::{holder, markers, switch_files};

const NOW: &str = "2026-01-02T03:04:05.000Z";

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn path(v: &Value) -> PathBuf {
    PathBuf::from(text(v))
}

fn value(v: impl serde::Serialize) -> Value {
    serde_json::to_value(v).unwrap_or_default()
}

fn numbers(v: &Value) -> Vec<i64> {
    v.as_array().into_iter().flatten().filter_map(Value::as_i64).collect()
}

fn list(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

fn map(v: &Value) -> HashMap<String, String> {
    v.as_object().into_iter().flatten().map(|(k, v)| (k.clone(), text(v).to_string())).collect()
}

#[derive(Default)]
struct Trace(Mutex<Vec<Value>>);

impl Trace {
    fn push(&self, v: Value) {
        lock(&self.0).push(v);
    }
    fn take(&self) -> Vec<Value> {
        std::mem::take(&mut lock(&self.0))
    }
}

struct FakeHost {
    trace: Arc<Trace>,
    db: Arc<Mutex<Connection>>,
}

impl Host for FakeHost {
    fn set_database_read_only(&self, on: bool) {
        self.trace.push(json!(["readOnly", on]));
        let _ = lock(&self.db).pragma_update(None, "query_only", on);
    }
    fn select_retired_database_file(&self, on: bool) {
        self.trace.push(json!(["retiredFile", on]));
    }
    fn restart_server(&self) {
        self.trace.push(json!(["restart"]));
    }
    fn primary_acquired(&self) {
        self.trace.push(json!(["primaryAcquired"]));
    }
    fn quiet_mode(&self) -> bool {
        false
    }
}

struct FakeInstance {
    entries: Vec<InstanceEntry>,
    id_segment: String,
    blobs: HashMap<Vec<u8>, String>,
}

impl InstanceFiles for FakeInstance {
    fn entries(&self) -> Vec<InstanceEntry> {
        self.entries.clone()
    }
    fn id_segment(&self) -> String {
        self.id_segment.clone()
    }
    fn find_cli_transcript(&self, session_id: &str, projects_dir: &Path) -> Option<PathBuf> {
        std::fs::read_dir(projects_dir).ok()?.flatten().map(|d| d.path().join(format!("{session_id}.jsonl"))).find(|p| p.exists())
    }
    fn decode_column(&self, blob: &[u8]) -> Option<String> {
        self.blobs.get(blob).cloned()
    }
}

struct FakeSecrets(String);

impl Secrets for FakeSecrets {
    fn read(&self, _name: &str) -> Option<String> {
        Some(self.0.clone())
    }
}

struct FakeClocks(Mutex<(f64, f64)>);

impl ElapsedClocks for FakeClocks {
    fn suspend_aware_ms(&self) -> f64 {
        lock(&self.0).0
    }
    fn wall_ms(&self) -> f64 {
        lock(&self.0).1
    }
}

/// The bucket of the scenarios: one object and a queue of how calls behave.
struct FakeStore {
    clocks: Arc<FakeClocks>,
    object: Mutex<Option<(String, LeaseObject)>>,
    etags: Mutex<u64>,
    behave: Mutex<VecDeque<String>>,
}

impl FakeStore {
    fn put(&self, lease: LeaseObject) -> String {
        let mut n = lock(&self.etags);
        *n += 1;
        let etag = format!("e{n}");
        *lock(&self.object) = Some((etag.clone(), lease));
        etag
    }
    fn next(&self) -> String {
        let how = lock(&self.behave).pop_front().unwrap_or_default();
        if let Some(ms) = how.strip_prefix("slow:").and_then(|m| m.parse::<f64>().ok()) {
            let mut c = lock(&self.clocks.0);
            c.0 += ms;
            c.1 += ms;
        }
        how
    }
    fn state(&self) -> Value {
        lock(&self.object).as_ref().map_or(Value::Null, |(etag, lease)| json!({ "etag": etag, "body": store::lease_body(lease) }))
    }
}

impl LeaseStore for FakeStore {
    fn read(&self) -> StoreFuture<'_, LeaseRead> {
        Box::pin(async move {
            if self.next() == "error" {
                return Err("boom".to_string());
            }
            Ok(lock(&self.object).clone().map_or(LeaseRead::Missing, |(etag, lease)| LeaseRead::Found { etag, lease }))
        })
    }
    fn write<'a>(&'a self, lease: &'a LeaseObject, condition: WriteCondition) -> StoreFuture<'a, LeaseWrite> {
        Box::pin(async move {
            let how = self.next();
            if how == "error" {
                return Err("boom".to_string());
            }
            if how == "conflict" {
                return Ok(LeaseWrite::Conflict);
            }
            let current = lock(&self.object).as_ref().map(|(etag, _)| etag.clone());
            let holds = match &condition {
                WriteCondition::IfMatch(etag) => current.as_ref() == Some(etag),
                WriteCondition::IfNoneMatch => current.is_none(),
            };
            if !holds {
                return Ok(LeaseWrite::Conflict);
            }
            let etag = self.put(lease.clone());
            if how == "lands-but-error" {
                return Err("boom".to_string());
            }
            Ok(LeaseWrite::Written { etag })
        })
    }
}

async fn lease_scenario(q: &Value) -> Value {
    let clocks = Arc::new(FakeClocks(Mutex::new((1000.0, 5000.0))));
    let bucket = Arc::new(FakeStore { clocks: clocks.clone(), object: Mutex::default(), etags: Mutex::default(), behave: Mutex::default() });
    if let Ok(lease) = serde_json::from_value::<LeaseObject>(q["object"].clone()) {
        bucket.put(lease);
    }
    let trace = Arc::new(Trace::default());
    let mut deps = LeaseDeps::new(
        (q["noStore"] != json!(true)).then(|| bucket.clone() as Arc<dyn LeaseStore>),
        (q["noClocks"] != json!(true)).then(|| clocks.clone() as Arc<dyn ElapsedClocks>),
        text(&q["machineId"]),
    );
    deps.nonce = Some("N1".into());
    deps.predecessor_nonce = q["predecessor"].as_str().map(str::to_string);
    deps.config_problem = q["problem"].as_str().map(str::to_string);
    let t = trace.clone();
    deps.on_alarm = Some(Box::new(move |a| t.push(json!(["alarm", a.kind, a.message]))));
    let t = trace.clone();
    deps.on_acquired = Some(Box::new(move |e| t.push(json!(["acquired", e]))));
    let t = trace.clone();
    deps.on_retired = Some(Box::new(move |l| t.push(json!(["retired", store::lease_body(l)]))));
    let lease = match PrimaryLease::new(deps) {
        Ok(lease) => lease,
        Err(error) => return json!({ "error": error }),
    };
    let mut out = Vec::new();
    for step in list(&q["steps"]) {
        let result = match text(&step["op"]) {
            "advance" => {
                let mut c = lock(&clocks.0);
                c.0 += step["suspend"].as_f64().unwrap_or(0.0);
                c.1 += step["wall"].as_f64().unwrap_or(0.0);
                Value::Null
            }
            "tick" => {
                lease.tick().await;
                Value::Null
            }
            "behave" => {
                lock(&bucket.behave).extend(list(&step["how"]).map(|h| text(h).to_string()));
                Value::Null
            }
            "put" => {
                if let Ok(object) = serde_json::from_value::<LeaseObject>(step["object"].clone()) {
                    bucket.put(object);
                }
                Value::Null
            }
            "isPrimary" => json!(lease.is_primary()),
            "writeAnyway" => json!(lease.write_anyway()),
            _ => Value::Null,
        };
        out.push(json!({ "result": result, "status": lease.status(), "events": trace.take(), "store": bucket.state() }));
    }
    Value::Array(out)
}

fn refusal(r: Option<Refusal>) -> Value {
    r.map_or(Value::Null, |r| {
        let headers: Map<String, Value> = r.headers.iter().map(|(k, v)| (k.to_string(), json!(v))).collect();
        json!({ "status": r.status, "headers": headers, "body": r.body })
    })
}

fn pairs(list: Vec<(&'static str, String)>) -> Value {
    Value::Object(list.into_iter().map(|(k, v)| (k.to_string(), json!(v))).collect())
}

fn role_scenario(q: &Value) -> Result<Value, String> {
    let db = Connection::open_with_flags(path(&q["db"]), OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(|e| e.to_string())?;
    let db = Arc::new(Mutex::new(db));
    let trace = Arc::new(Trace::default());
    let local = text(&q["localId"]).to_string();
    let mut deps = RoleDeps::new(db.clone(), path(&q["stateFile"]), move || local.clone());
    // The parity with Bun is about the role; the person's signature is this server's own rule.
    deps.vouches = Box::new(|_, _, _| true);
    deps.now = Box::new(|| NOW.to_string());
    let t = trace.clone();
    deps.log = Box::new(move |line| t.push(json!(["log", line])));
    let role = Arc::new(PrimaryRole::new(deps)?);
    let hold = Arc::new(BootHold::new(role.clone()));
    let host = Arc::new(FakeHost { trace: trace.clone(), db });
    let fence = Arc::new(Fence::new(role.clone(), hold.clone(), host, path(&q["appDataDir"])));
    let mut out = vec![json!({ "events": trace.take() })];
    for step in list(&q["steps"]) {
        let req = map(&step["headers"]);
        let device = step["device"].as_str();
        let epoch = step["epoch"].as_i64().unwrap_or(0);
        let result = match text(&step["op"]) {
            "state" => value(role.state()),
            "isPrimary" => json!(role.is_primary()),
            "adopt" => match role.adopt(text(&step["machineId"]), epoch) {
                Ok(s) => value(s),
                Err(error) => json!({ "error": error }),
            },
            "follow" => {
                role.follow_lease(epoch, text(&step["machineId"]));
                Value::Null
            }
            "rejectStale" => refusal(role.reject_stale(&req)),
            "adoptFrom" => json!(role.adopt_from(&req, device)),
            "guard" => refusal(role.guard_nodes_call(&req, device)),
            "called" => json!(role.last_call_from_primary().is_some()),
            "channel" => value(role.channel()),
            "record" => match serde_json::from_value::<PairingClaim>(step["claim"].clone()) {
                Ok(claim) => json!(role.record_channel(&claim).err()),
                Err(error) => json!({ "error": error.to_string() }),
            },
            "outgoing" => pairs(role.outgoing_headers()),
            "pairing" => pairs(role.pairing_headers()),
            "nodeStateHeaders" => pairs(boot_hold::node_state_headers(Some(&role))),
            "startHold" => {
                let nodes: Vec<PrimaryHoldNode> =
                    list(&step["nodes"]).map(|n| PrimaryHoldNode { id: text(&n["id"]).into(), name: text(&n["name"]).into() }).collect();
                let (all, one) = (nodes.clone(), nodes);
                let (t1, t2, t3) = (trace.clone(), trace.clone(), trace.clone());
                hold.start(HoldDeps {
                    paired_nodes: Box::new(move || all.clone()),
                    node_for: Box::new(move |url| one.iter().find(|n| url.contains(n.id.as_str())).cloned()),
                    on_change: Box::new(move |s| t1.push(json!(["change", s]))),
                    log: Box::new(move |line| t2.push(json!(["log", line]))),
                    on_released_by_hand: Some(Box::new(move || t3.push(json!(["byHand"])))),
                });
                Value::Null
            }
            "nodeAnswer" => {
                hold.note_node_answer(text(&step["url"]), &req);
                Value::Null
            }
            "releaseByHand" => json!(hold.release_by_hand()),
            "holdStatus" => value(hold.status()),
            "gated" => refusal(fence.gated_refusal(|| None, text(&step["path"]), text(&step["method"]))),
            "setFence" => {
                fence.set(serde_json::from_value(step["state"].clone()).ok());
                Value::Null
            }
            "holdRetired" => {
                let t = trace.clone();
                fence.hold_retired_role(&move |line| t.push(json!(["log", line])));
                Value::Null
            }
            "reclaim" => match fence.reclaim() {
                Ok(epoch) => json!({ "ok": true, "epoch": epoch }),
                Err((code, error)) => json!({ "ok": false, "code": code, "error": error }),
            },
            "stale" => {
                let t = trace.clone();
                let deps = ReplacedDeps {
                    fence: fence.clone(),
                    machine_for: Box::new(|url| url.starts_with("http://node").then(|| ("m-node".to_string(), "Node".to_string()))),
                    stop_replica: step["replicaFails"].as_str().map(|why| {
                        let why = why.to_string();
                        Box::new(move || Some(why.clone())) as Box<dyn Fn() -> Option<String> + Send + Sync>
                    }),
                    now: Box::new(|| NOW.to_string()),
                    log: Box::new(move |line| t.push(json!(["log", line]))),
                };
                value(retire_on_stale_answer(&deps, text(&step["url"]), &step["body"]))
            }
            _ => Value::Null,
        };
        out.push(json!({ "result": result, "events": trace.take() }));
    }
    Ok(Value::Array(out))
}

fn verdict(v: Result<CommitVerdict, String>) -> Value {
    match v {
        Ok(CommitVerdict::Committed(counts)) => json!({ "ok": true, "counts": counts }),
        Ok(CommitVerdict::Refused { code, error }) => json!({ "ok": false, "code": code, "error": error }),
        Err(error) => json!({ "threw": error }),
    }
}

fn open(v: &Value) -> Result<Connection, String> {
    Connection::open_with_flags(path(v), OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())
}

fn switch_op(op: &str, q: &Value) -> Result<Value, String> {
    let blobs = map(&q["blobs"]).into_iter().filter_map(|(k, v)| Some((base64::engine::general_purpose::STANDARD.decode(k).ok()?, v))).collect();
    let instance = Arc::new(FakeInstance {
        entries: serde_json::from_value(q["entries"].clone()).map_err(|e| e.to_string())?,
        id_segment: text(&q["idSegment"]).into(),
        blobs,
    });
    let sw = Switch::new(instance.clone())?;
    let state_dir = path(&q["stateDir"]);
    let free = |_: &Path| q["free"].as_u64().or(Some(u64::MAX / 2));
    let receive = q.get("receive").filter(|r| r.is_object()).map(|r| {
        let replica: ReplicaCommands = serde_json::from_value(r["replica"].clone()).unwrap_or_default();
        let mut checks = ReceiveChecks::new(path(&r["secretsDir"]), path(&r["appDataDir"]), path(&r["dbPath"]), path(&r["projectsDir"]), replica);
        let holders = numbers(&r["holders"]);
        checks.holders_of = Box::new(move |_| holders.clone());
        checks.now = Box::new(|| NOW.to_string());
        checks
    });
    Ok(match op {
        "bundleTargets" => json!(list(&q["names"]).map(|n| sw.bundle_target(text(n))).collect::<Vec<_>>()),
        "collect" => {
            let dirs: SwitchDirs = serde_json::from_value(q["dirs"].clone()).map_err(|e| e.to_string())?;
            let db = open(&q["db"])?;
            let transcripts = sw.collect_transcripts(&db, &path(&q["projectsDir"]))?;
            let attachments = sw.collect_attachment_files(&dirs, &transcripts, Some(&db), text(&q["home"]))?;
            let whole = sw.collect_attachment_files(&dirs, &[], None, text(&q["home"]))?;
            let decode = |blob: &[u8]| instance.decode_column(blob);
            let working =
                switch_files::working_set_media_relative_paths(&db, &path(&q["media"]), text(&q["home"]), std::time::SystemTime::now(), &decode)?;
            json!({ "state": sw.collect_state_files(&dirs)?, "transcripts": transcripts, "attachments": attachments, "whole": whole, "working": working })
        }
        "chunk" => match sw.write_incoming_chunk(&state_dir, text(&q["name"]), q["offset"].as_u64().unwrap_or(0), text(&q["text"]).as_bytes()) {
            Ok(n) => json!({ "size": n }),
            Err(error) => json!({ "threw": error }),
        },
        "commit" => verdict(sw.commit_incoming(
            &state_dir,
            &q["manifest"],
            &CommitLocal { hostname: text(&q["hostname"]), epoch: q["epoch"].as_i64().unwrap_or(0), free_bytes: &free, receive: receive.as_ref() },
        )),
        "copied" => {
            let files: Vec<switch::ManifestFile> = serde_json::from_value(q["files"].clone()).map_err(|e| e.to_string())?;
            json!(sw.names_already_copied(&state_dir, &files, receive.as_ref())?)
        }
        "apply" => {
            let trace = Arc::new(Trace::default());
            let t = trace.clone();
            let holders = numbers(&q["holders"]);
            // One answer per call, for a supervisor that brings the replica back part way through.
            let in_turn: Mutex<VecDeque<Vec<i64>>> = Mutex::new(list(&q["holdersInTurn"]).map(numbers).collect());
            let applied = sw.apply_pending_primary_change(&PendingChange {
                state_dir,
                secrets_dir: path(&q["secretsDir"]),
                db_path: path(&q["dbPath"]),
                app_data_dir: path(&q["appDataDir"]),
                projects_dir: path(&q["projectsDir"]),
                replica: serde_json::from_value(q["replica"].clone()).unwrap_or_default(),
                holders_of: Box::new(move |_| lock(&in_turn).pop_front().unwrap_or_else(|| holders.clone())),
                now: Box::new(|| NOW.to_string()),
                log: Box::new(move |line| t.push(json!(line))),
            });
            match applied {
                Ok(a) => json!({ "applied": a.map(|a| if a == switch::Applied::Restored { "restored" } else { "set-aside" }), "log": trace.take() }),
                Err(error) => json!({ "threw": error, "log": trace.take() }),
            }
        }
        _ => json!({ "unknown": op }),
    })
}

async fn s3_call(q: &Value) -> Result<Value, String> {
    let settings = serde_json::from_value(q["settings"].clone()).map_err(|e| e.to_string())?;
    let s3 = store::S3LeaseStore::new(settings, Arc::new(FakeSecrets(text(&q["secret"]).into())))?;
    let bounded = Duration::from_secs(5);
    if q["write"].is_null() {
        return Ok(match tokio::time::timeout(bounded, s3.read()).await.map_err(|_| "timeout")?? {
            LeaseRead::Missing => json!({ "kind": "missing" }),
            LeaseRead::Found { etag, lease } => json!({ "kind": "found", "etag": etag, "lease": store::lease_body(&lease) }),
        });
    }
    let lease: LeaseObject = serde_json::from_value(q["write"].clone()).map_err(|e| e.to_string())?;
    let condition = q["ifMatch"].as_str().map_or(WriteCondition::IfNoneMatch, |e| WriteCondition::IfMatch(e.into()));
    Ok(match tokio::time::timeout(bounded, s3.write(&lease, condition)).await.map_err(|_| "timeout")?? {
        LeaseWrite::Written { etag } => json!({ "kind": "written", "etag": etag }),
        LeaseWrite::Conflict => json!({ "kind": "conflict" }),
    })
}

async fn answer(q: &Value) -> Value {
    let op = text(&q["op"]);
    match op {
        "parseLease" => json!(list(&q["texts"]).map(|t| store::parse_lease_object(text(t)).map(|l| store::lease_body(&l))).collect::<Vec<_>>()),
        "config" => {
            let env = map(&q["env"]);
            let config = match store::lease_config_from_env(&env) {
                store::LeaseConfig::Off => json!({ "kind": "off" }),
                store::LeaseConfig::On(settings) => json!({ "kind": "on", "settings": settings }),
                store::LeaseConfig::Broken(missing) => json!({ "kind": "broken", "missing": missing }),
            };
            json!({ "config": config, "refusal": store::lease_refusal(&env).map(|(code, error)| json!({ "code": code, "error": error })) })
        }
        "credentials" => json!(list(&q["texts"])
            .map(|t| store::parse_credentials(t.as_str()).map(|c| json!({ "accessKeyId": c.access_key_id, "secretAccessKey": c.secret_access_key })))
            .collect::<Vec<_>>()),
        "sign" => {
            let Ok(credentials) = serde_json::from_value(q["credentials"].clone()) else { return Value::Null };
            let sent: Vec<(String, String)> = map(&q["headers"]).into_iter().collect();
            json!(store::sign_s3_request(
                text(&q["method"]),
                text(&q["url"]),
                &sent,
                text(&q["body"]),
                &credentials,
                text(&q["region"]),
                q["now"].as_i64().unwrap_or(0)
            ))
        }
        "s3" => s3_call(q).await.unwrap_or_else(|error| json!({ "error": error })),
        "predecessor" => {
            let alive = numbers(&q["alive"]);
            json!(holder::predecessor_nonce(&path(&q["file"]), &|p| alive.contains(&p), q["self"].as_i64().unwrap_or(0)))
        }
        "recordHolder" => {
            holder::record_lease_holder(&path(&q["file"]), text(&q["nonce"]), q["pid"].as_i64().unwrap_or(0), &|_| {});
            Value::Null
        }
        "lease" => lease_scenario(q).await,
        "role" => role_scenario(q).unwrap_or_else(|error| json!({ "error": error })),
        "nodeRules" => {
            let states: Vec<Value> = list(&q["headers"]).map(|h| value(boot_hold::read_node_state(&map(h)))).collect();
            let rows: Vec<boot_hold::MachineRow> = serde_json::from_value(q["rows"].clone()).unwrap_or_default();
            let paired = boot_hold::paired_nodes_for_hold(rows, "me", &|id| (id != "no-token").then(|| "t".into()), &|u| u.starts_with("cloud:"));
            json!({ "states": states, "paired": paired })
        }
        "retiredMatrix" => json!(list(&q["cases"])
            .filter_map(|c| {
                let phase = serde_json::from_value(c[2].clone()).ok()?;
                Some(switch::is_refused_when_retired(text(&c[0]), text(&c[1]), phase))
            })
            .collect::<Vec<_>>()),
        "readRetired" => value(markers::read_retired(&path(&q["dir"]))),
        "writeRetired" => match serde_json::from_value(q["state"].clone()) {
            Ok(state) => json!(markers::write_retired(&path(&q["dir"]), &state).is_ok()),
            Err(error) => json!({ "error": error.to_string() }),
        },
        "readStatus" => json!(markers::read_restore_status(&path(&q["dir"]))),
        "writeStatus" => {
            let status = q["status"].as_object().cloned().unwrap_or_default();
            json!(markers::write_restore_status(&path(&q["dir"]), status, NOW).is_ok())
        }
        "confirms" => json!(markers::confirms_restore(text(&q["hash"]), text(&q["secret"]))),
        "replica" => {
            let trace = Trace::default();
            let failure = run_replica_command(text(&q["what"]), text(&q["command"]), &|l| trace.push(json!(l)));
            json!({ "failure": failure, "log": trace.take() })
        }
        "watching" => {
            let holders = numbers(&q["holders"]);
            json!(replica_watching(&path(&q["db"]), &|_| holders.clone()))
        }
        "snapshot" => match open(&q["db"]).and_then(|db| switch::snapshot_database(&db, &path(&q["dest"]))) {
            Ok(counts) => json!({ "counts": counts }),
            Err(error) => json!({ "threw": error }),
        },
        "verify" => match switch::verify_database_file(&path(&q["path"])) {
            Ok(counts) => json!({ "counts": counts }),
            Err(error) => json!({ "threw": error }),
        },
        _ => switch_op(op, q).unwrap_or_else(|error| json!({ "threw": error })),
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(q) => answer(&q).await,
            Err(error) => json!({ "bad": error.to_string() }),
        };
        if writeln!(stdout, "{reply}").and_then(|()| stdout.flush()).is_err() {
            break;
        }
    }
}
