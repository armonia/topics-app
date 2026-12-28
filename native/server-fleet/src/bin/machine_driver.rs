//! Answers `parity/machine.test.ts`: one JSON request per line, one JSON answer
//! per line. Not a server. Every other slice is a fake here, the same one the
//! Bun side of the test uses.

use std::cmp::Ordering;
use std::collections::HashSet;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};
use topics_server_core::Db;
use topics_server_fleet::api::machine::*;
use topics_server_fleet::machine::health::{self, CardRun, HealthDeps, HealthTarget, Sample};
use topics_server_fleet::machine::security::{self, ProbeEnv, ProbeIo};
use topics_server_fleet::machine::store::Reported;
use topics_server_fleet::machine::{capabilities, cpu, exposure, firewall, health_probes, jsdate, metrics, parse, settings, ssh, stop_notice};
use topics_server_fleet::ports::machine::*;

fn ready<T: Send + 'static>(value: T) -> Fut<'static, T> {
    Box::pin(async move { value })
}

struct Utc;
impl Calendar for Utc {
    fn zoned_parts(&self, ms: i64) -> ZonedParts {
        let iso = topics_server_core::js::iso_time(ms);
        let at = |a: usize, b: usize| iso.get(a..b).and_then(|s| s.parse().ok()).unwrap_or(0);
        ZonedParts { day: at(8, 10), month: at(5, 7), hour: at(11, 13) }
    }
    fn start_of_day_ms(&self, ms: i64) -> i64 {
        ms.div_euclid(86_400_000) * 86_400_000
    }
    fn utc_offset_ms(&self, _ms: i64) -> i64 {
        0
    }
}

struct Numeric;
impl Versions for Numeric {
    fn compare(&self, a: &[u64], b: &[u64]) -> Ordering {
        (0..a.len().max(b.len())).map(|i| a.get(i).unwrap_or(&0).cmp(b.get(i).unwrap_or(&0))).find(|o| o.is_ne()).unwrap_or(Ordering::Equal)
    }
}

/// The pressure check is another slice's: the fake echoes what it was given.
struct Pressure;
impl MemoryPressure for Pressure {
    fn history_path(&self, dir: &str) -> String {
        format!("{dir}/machine-health/memory-history.jsonl")
    }
    fn check(&self, text: Option<&str>, now_s: i64) -> SecurityCheck {
        SecurityCheck { key: "pressure".into(), status: CheckStatus::Info, detail: format!("{}@{now_s}", text.unwrap_or("")), msgs: None }
    }
}

/// `envOf` of `machine-security.test.ts`: the first prefix that matches answers.
struct Recorded {
    answers: Vec<(String, RunResult)>,
    files: Map<String, Value>,
    ran: Mutex<Vec<String>>,
}

impl Recorded {
    fn new(args: &Value) -> Self {
        let answers = args["answers"].as_array().into_iter().flatten().map(|a| (a[0].as_str().unwrap_or("").to_string(), serde_json::from_value(a[1].clone()).unwrap_or_default())).collect();
        Self { answers, files: args["files"].as_object().cloned().unwrap_or_default(), ran: Mutex::default() }
    }

    fn answer(&self, argv: &[String]) -> RunResult {
        let line = argv.join(" ");
        self.ran.lock().unwrap_or_else(|p| p.into_inner()).push(line.clone());
        self.answers.iter().find(|(k, _)| line.starts_with(k.as_str())).map_or(RunResult { code: None, missing: true, ..Default::default() }, |(_, r)| r.clone())
    }
}

impl ProbeIo for Recorded {
    fn run(&self, argv: Vec<String>, _timeout: Option<Duration>) -> Fut<'_, RunResult> {
        ready(self.answer(&argv))
    }
    fn read_file(&self, path: String) -> Fut<'_, Option<String>> {
        ready(self.files.get(&path).and_then(Value::as_str).map(str::to_string))
    }
    fn list_dir(&self, path: String) -> Fut<'_, Option<Vec<String>>> {
        let prefix = format!("{path}/");
        let names: Vec<String> = self.files.keys().filter_map(|f| f.strip_prefix(&prefix)).map(str::to_string).collect();
        ready((!names.is_empty()).then_some(names))
    }
    fn mtime_ms(&self, path: String) -> Fut<'_, Option<f64>> {
        ready(self.files.get(&path).and_then(Value::as_f64))
    }
}

impl BoundedRunner for Recorded {
    fn run(&self, argv: Vec<String>, _timeout: Duration) -> Fut<'_, RunResult> {
        ready(self.answer(&argv))
    }
}

fn env_of(args: &Value, io: Arc<Recorded>) -> ProbeEnv {
    let now = args["now"].as_i64().unwrap_or(0);
    ProbeEnv {
        platform: args["platform"].as_str().unwrap_or("linux").into(),
        io,
        app_data_dir: "/data".into(),
        now: Arc::new(move || now),
        machine_health: args["machineHealth"].as_str().map(|raw| parse_machine_health_settings(Some(raw))),
        home_dir: "/home/u".into(),
        calendar: Arc::new(Utc),
        versions: Arc::new(Numeric),
        pressure: Arc::new(Pressure),
    }
}

struct FakePorts(HashSet<u32>);
impl exposure::PortProbe for FakePorts {
    fn answers<'a>(&'a self, _host: &'a str, port: u32, _timeout: Duration) -> Fut<'a, bool> {
        let open = self.0.contains(&port);
        Box::pin(async move { open })
    }
}

struct Round {
    args: Value,
    log: Arc<Mutex<Vec<String>>>,
}

impl HealthDeps for Round {
    fn targets(&self) -> Fut<'_, Vec<HealthTarget>> {
        let targets = self.args["targets"].as_array().into_iter().flatten().map(|t| HealthTarget {
            id: t["id"].as_str().unwrap_or("").into(),
            name: t["name"].as_str().unwrap_or("").into(),
            kind: if t["kind"] == "local" { "local" } else { "remote" },
        });
        ready(targets.collect())
    }
    fn read_metrics<'a>(&'a self, target: &'a HealthTarget) -> Fut<'a, Option<(Option<f64>, Option<f64>)>> {
        let m = self.args["metrics"][&target.id].clone();
        Box::pin(async move { m.is_object().then(|| (m["cpu"].as_f64(), m["mem"].as_f64())) })
    }
    fn external_samples<'a>(&'a self, target: &'a HealthTarget, _since: i64) -> Fut<'a, Vec<Sample>> {
        let list = serde_json::from_value(self.args["external"][&target.id].clone()).unwrap_or_default();
        Box::pin(async move { list })
    }
    fn probe<'a>(&'a self, target: &'a HealthTarget) -> Fut<'a, Option<MachineSecurityReport>> {
        let report = serde_json::from_value(self.args["reports"][&target.id].clone()).ok();
        Box::pin(async move { report })
    }
    fn attempts_today(&self, _since: i64) -> Fut<'_, Vec<CardRun>> {
        ready(serde_json::from_value(self.args["attempts"].clone()).unwrap_or_default())
    }
    fn attribute<'a>(&'a self, machine_id: Option<&'a str>) -> Fut<'a, Option<String>> {
        let id = machine_id.map_or_else(|| Some("local".to_string()), |m| (m != "cloud").then(|| m.to_string()));
        Box::pin(async move { id })
    }
    fn on_round(&self, machines: RoundMachines) -> Fut<'_, Result<(), String>> {
        self.log.lock().unwrap_or_else(|p| p.into_inner()).push(machines.iter().map(|m| m.0.as_str()).collect::<Vec<_>>().join(","));
        ready(Ok(()))
    }
    fn now(&self) -> i64 {
        self.args["now"].as_i64().unwrap_or(0)
    }
    fn calendar(&self) -> &dyn Calendar {
        &Utc
    }
    fn log(&self, _line: &str) {}
}

struct FakeChat {
    args: Value,
    out: Mutex<Vec<Value>>,
}

impl FakeChat {
    fn push(&self, v: Value) {
        self.out.lock().unwrap_or_else(|p| p.into_inner()).push(v);
    }
}

impl Chat for FakeChat {
    fn stop_text(&self, cause: &str) -> String {
        format!("stopped: {cause}")
    }
    fn take_closed_notices(&self, _key: &str) -> Vec<Value> {
        self.args["notices"].as_array().cloned().unwrap_or_default()
    }
    fn message_by_id(&self, id: &str) -> Option<Value> {
        self.args["messages"].get(id).cloned()
    }
    fn local_thread(&self, _key: &str) -> Vec<Value> {
        self.args["thread"].as_array().cloned().unwrap_or_default()
    }
    fn append_assistant(&self, key: &str, blocks: &[Value]) -> Value {
        self.push(json!(["append", key, blocks]));
        json!("new-id")
    }
    fn broadcast(&self, frame: Value) {
        self.push(json!(["broadcast", frame]));
    }
}

struct Gate;
impl CpuGate for Gate {
    fn closed(&self, busy: f64, was: bool) -> bool {
        busy >= 60.0 || (busy >= 50.0 && was)
    }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

fn from<T: serde::de::DeserializeOwned + Default>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

fn to(v: impl serde::Serialize) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}

async fn store_ops(args: &Value) -> Value {
    let db = Db::new(Some(PathBuf::from(text(&args["db"]))), OWNED_TABLES.iter().map(|t| t.to_string()));
    let store = MachineStore::with_hostname(db, PathBuf::from(text(&args["baseDir"])), Arc::new(Gate), text(&args["hostname"]).into());
    let mut out = Vec::new();
    let mut ids: Vec<String> = Vec::new();
    for op in args["ops"].as_array().into_iter().flatten() {
        let a = &op["args"];
        // `#n` is the id returned by the n-th operation.
        let id = |v: &Value| {
            let s = text(v);
            s.strip_prefix('#').and_then(|n| n.parse::<usize>().ok()).and_then(|n| ids.get(n).cloned()).unwrap_or_else(|| s.to_string())
        };
        let s = |v: &Value| v.as_str().map(str::to_string);
        // Distinct times between operations, as the Bun side has.
        tokio::time::sleep(Duration::from_millis(2)).await;
        let result: Result<Value, StoreError> = async {
            Ok(match text(&op["op"]) {
                "upsertLocal" => to(store.upsert_local().await?),
                "getLocal" => to(store.get_local().await?),
                "get" => to(store.get(&id(&a[0])).await?),
                "getByHostname" => to(store.get_by_hostname(text(&a[0])).await?),
                "list" => to(store.list().await?),
                "markStaleOffline" => to(store.mark_stale_offline(a[0].as_i64().unwrap_or(0)).await?),
                "upsertNode" => to(store.upsert_node(text(&a[0]["hostname"]), text(&a[0]["name"]), text(&a[0]["baseUrl"]), a[0]["reportedHostname"].as_str()).await?),
                "setNodeHostname" => to(store.set_node_hostname(&id(&a[0]), text(&a[1])).await?),
                "touchNode" => to(store.touch_node(&id(&a[0])).await?),
                "markNodeOffline" => to(store.mark_node_offline(&id(&a[0])).await?),
                "rename" => to(store.rename(&id(&a[0]), text(&a[1])).await?),
                "setSlots" => to(store.set_slots(&id(&a[0]), a[1].as_i64()).await?),
                "getOffloadCleanup" => {
                    let (root, after) = store.offload_cleanup(&id(&a[0])).await?;
                    json!({ "root": root, "afterMin": after })
                }
                "setOffloadCleanup" => to(store.set_offload_cleanup(&id(&a[0]), a[1].as_str(), a[2].as_i64()).await?),
                "setOffloadConfig" => to(store.set_offload_config(&id(&a[0]), a[1].as_str()).await?),
                "recordReported" => {
                    let r = &a[1];
                    let number = |k: &str| r.get(k).map(Value::as_f64);
                    let input = Reported {
                        version: s(&r["version"]),
                        models: r.get("models").filter(|v| v.is_array()).map(from),
                        runtimes: r.get("runtimes").filter(|v| v.is_array()).map(from),
                        free_memory_mb: number("freeMemoryMb"),
                        free_disk_gb: number("freeDiskGb"),
                        cpu_busy_percent: number("cpuBusyPercent"),
                        resource_report: r["resourceReport"].as_bool(),
                        capabilities: serde_json::from_value(r["capabilities"].clone()).ok(),
                    };
                    to(store.record_reported(&id(&a[0]), input).await?)
                }
                "recordWorktreeReport" => {
                    store.record_worktree_report(&id(&a[0]), a[1]["supported"].as_bool().unwrap_or(false), a[1]["summary"].clone()).await?;
                    Value::Null
                }
                "worktreeReport" => to(store.worktree_report(&id(&a[0])).await?),
                "delete" => to(store.delete(&id(&a[0])).await?),
                other => json!({ "unknownOp": other }),
            })
        }
        .await;
        let value = result.unwrap_or_else(|e| json!({ "error": e.to_string() }));
        ids.push(value["id"].as_str().unwrap_or("").to_string());
        out.push(value);
    }
    Value::Array(out)
}

async fn answer(name: &str, a: &Value) -> Value {
    let t = text(&a["text"]);
    let now = a["now"].as_i64().unwrap_or(0);
    match name {
        "parse" => json!({
            "history": parse::mac_install_history(t, &Utc),
            "lastSecurity": parse::last_mac_security_update(&parse::mac_install_history(t, &Utc)),
            "xprotect": parse::last_xprotect(&parse::mac_install_history(t, &Utc)),
            "pending": parse::mac_pending_updates(t, a["installed"].as_str(), &Utc, &Numeric),
            "fileVault": parse::file_vault(t),
            "macFirewall": parse::mac_firewall(t),
            "sshdT": parse::sshd_t(t),
            "sshdConfig": parse::sshd_config(t),
            "netstat": parse::netstat_listening(t),
            "kv": parse::key_value_lines(t),
            "autopatch": parse::autopatch_log(t, &Utc),
            "apt": parse::apt_history(t, &Utc),
            "aptPending": parse::apt_security_pending(t),
            "failed": parse::failed_logins(t, None, &Utc),
            "failedSince": parse::failed_logins(t, a["since"].as_i64(), &Utc),
            "gocryptfs": parse::gocryptfs_mounts(t),
            "launchctl": health_probes::parse_launchctl_list(t),
            "backupTime": health_probes::parse_backup_time(t, &Utc),
            "date": jsdate::parse(t, &Utc),
            "iptables": firewall::iptables_blocks_input(t),
            "nft4": firewall::nft_blocks_input(t, firewall::Family::Ip),
            "nft6": firewall::nft_blocks_input(t, firewall::Family::Ip6),
            "sockets": firewall::listen_sockets(t),
            "globalV6": firewall::has_global_ipv6(t),
            "netDev": metrics::parse_proc_net_dev(t).map(|(rx, tx)| json!({ "rx": rx, "tx": tx })),
            "memPct": metrics::parse_proc_memory_pct(t),
            "clip": security::clip(t),
        }),
        "declared" => to(parse::declared_private(&a["json"])),
        "assess" => {
            let input: firewall::FirewallInputs = serde_json::from_value(a["input"].clone()).unwrap_or_default();
            let sockets = a["sockets"].as_str().map(firewall::listen_sockets);
            to(firewall::assess(&input, sockets.as_deref(), a["v6"].as_bool()))
        }
        "probe" => {
            let io = Arc::new(Recorded::new(a));
            to(probe_machine_security(&env_of(a, io)).await)
        }
        "unavailable" => to(security::probe_unavailable_report(now)),
        "compose" => serde_json::from_value(a["facts"].clone()).map_or(Value::Null, |f| to(security::compose_access(&f))),
        "powershell" => json!([security::WINDOWS_UPDATES, security::WINDOWS_DISK, security::WINDOWS_ACCESS, security::WINDOWS_ANTIVIRUS].map(security::powershell_argv)),
        "sshProbe" => {
            let io = Arc::new(Recorded::new(a));
            let base = env_of(a, io.clone());
            let server = ssh::parse_ssh_servers(&json!([a["server"]])).pop();
            let Some(server) = server else { return Value::Null };
            let control = a["controlDir"].as_str().map(PathBuf::from);
            let last = serde_json::from_value(a["last"].clone()).ok();
            let report = ssh::probe_ssh_server(&base, &server, io.clone(), control, last).await;
            let mut ran = io.ran.lock().unwrap_or_else(|p| p.into_inner()).clone();
            ran.sort();
            json!({ "report": report, "ran": ran })
        }
        "sshHelpers" => {
            let servers = ssh::parse_ssh_servers(&a["servers"]);
            let dir = a["controlDir"].as_str().map(PathBuf::from);
            json!({
                "servers": servers,
                "ids": servers.iter().map(ssh::ssh_server_id).collect::<Vec<_>>(),
                "argv": servers.iter().map(|s| ssh::ssh_argv(s, &[t.to_string(), "-a".into()], Duration::from_millis(a["timeout"].as_u64().unwrap_or(12000)), dir.as_deref())).collect::<Vec<_>>(),
                "close": servers.iter().map(|s| ssh::ssh_close_control_argv(s, &dir.clone().unwrap_or_else(|| "/c".into()))).collect::<Vec<_>>(),
                "quoted": ssh::shell_quote(t),
                "fits": ssh::fits_control_socket(&PathBuf::from(t)),
                "control": ssh::ssh_control_dir(&PathBuf::from(t)),
            })
        }
        "exposure" => {
            let memory = exposure::MeasureMemory::default();
            let mut out = Vec::new();
            for step in a["steps"].as_array().into_iter().flatten() {
                let Ok(report) = serde_json::from_value(step["report"].clone()) else { continue };
                let probe = Arc::new(FakePorts(from::<Vec<u32>>(&step["open"]).into_iter().collect()));
                out.push(exposure::apply_exposure(report, step["host"].as_str(), probe, step["now"].as_i64().unwrap_or(0), &memory).await);
            }
            json!({
                "reports": out,
                "public": from::<Vec<String>>(&a["ips"]).iter().map(|i| exposure::is_public_ipv4(i)).collect::<Vec<_>>(),
                "poolIp": exposure::pool_ip_of(text(&a["pool"]), text(&a["machine"])),
            })
        }
        "history" => {
            let mut list: Vec<Sample> = Vec::new();
            for s in from::<Vec<Value>>(&a["samples"]) {
                if let Ok(s) = serde_json::from_value(s) {
                    list = health::push_sample(&list, s);
                }
            }
            json!({
                "list": list,
                "history": health::build_history(&list, a["nowS"].as_i64().unwrap_or(0)),
                "log": health::samples_from_minute_log(t, a["sinceS"].as_i64().unwrap_or(0)),
                "perHour": health::cards_per_hour(&from::<Vec<String>>(&a["created"]), now, &Utc),
            })
        }
        "cardRuns" => {
            let db = Db::new(Some(PathBuf::from(text(&a["db"]))), []);
            let since = a["since"].as_i64().unwrap_or(0);
            db.read(move |c| health::card_runs_today(c, since)).await.map_or(Value::Null, to)
        }
        "rounds" => {
            let log = Arc::new(Mutex::new(Vec::new()));
            let (file, state) = (PathBuf::from(text(&a["file"])), PathBuf::from(text(&a["state"])));
            let mut files = Vec::new();
            for round in a["rounds"].as_array().into_iter().flatten() {
                // A new instance each time: the state comes back from its file.
                let h = health::MachineHealth::new(Arc::new(Round { args: round.clone(), log: log.clone() }), file.clone(), state.clone());
                h.tick().await;
                let read = |p: &PathBuf| std::fs::read_to_string(p).unwrap_or_default();
                files.push(json!([read(&file), read(&state)]));
            }
            let log = log.lock().unwrap_or_else(|p| p.into_inner()).clone();
            json!({ "files": files, "onRound": log })
        }
        "alerts" => {
            let prev = a["prev"].as_object().cloned().unwrap_or_default();
            let next: RoundMachines = a["next"].as_array().into_iter().flatten().filter_map(|m| Some((text(&m[0]).to_string(), text(&m[1]).to_string(), serde_json::from_value(m[2].clone()).ok()?))).collect();
            let open: HashSet<String> = from::<Vec<String>>(&a["openCards"]).into_iter().collect();
            to(security_alerts(&prev, &next, &open, now))
        }
        "settings" => json!({ "parsed": parse_machine_health_settings(a["raw"].as_str()), "normalized": a["raw"].as_str().and_then(normalize_machine_health_setting) }),
        "requires" => match capabilities::parse_requires(&a["raw"]) {
            Ok(value) => json!({ "ok": true, "value": value }),
            Err(error) => json!({ "ok": false, "error": error }),
        },
        "capabilities" => {
            let caps = capabilities::capabilities_from_wire(&a["wire"]);
            let requires: Vec<String> = from(&a["requires"]);
            let missing = missing_capabilities(caps.as_ref(), &requires);
            let on_path: HashSet<String> = from::<Vec<String>>(&a["onPath"]).into_iter().collect();
            let which = |n: &str| on_path.contains(n);
            json!({
                "caps": caps,
                "missing": missing,
                "described": describe_missing(&missing),
                "wait": capability_wait_reason(&missing, a["holder"].as_str()),
                "column": requires_from_column(a["column"].as_str()),
                "os": os_of_platform(a["platform"].as_str()),
                "local": capabilities::local_capabilities(text(&a["platform"]), &which, &from::<Vec<String>>(&a["secrets"]), a["declared"].as_str(), false),
                "declared": capabilities::declared_tools(a["declared"].as_str(), &which, &["ssh"]),
            })
        }
        "which" => {
            let path = std::env::var_os("PATH");
            json!(from::<Vec<String>>(&a["names"]).iter().map(|n| capabilities::on_path(n, path.as_deref())).collect::<Vec<_>>())
        }
        "metrics" => json!({
            "readout": metrics::mem_pct_from_readout(&a["readout"]),
            "mem": metrics::read_mem_pct(a["gate"].as_f64(), text(&a["platform"]), || a["meminfo"].as_str().map(str::to_string), a["total"].as_f64().unwrap_or(0.0), a["free"].as_f64().unwrap_or(0.0)),
        }),
        "cpu" => {
            let steps: Arc<Mutex<(Option<Vec<cpu::CoreTimes>>, i64)>> = Arc::default();
            let (read, clock) = (steps.clone(), steps.clone());
            let sampler = CpuSampler::new(move || read.lock().ok()?.0.clone(), Arc::new(move || clock.lock().map_or(0, |s| s.1)));
            let mut out = Vec::new();
            for step in a["steps"].as_array().into_iter().flatten() {
                if let Ok(mut s) = steps.lock() {
                    *s = (serde_json::from_value(step["cpus"].clone()).ok(), step["at"].as_i64().unwrap_or(0));
                }
                out.push(sampler.sample(step["fallback"].as_f64()));
            }
            json!(out)
        }
        "stop" => {
            let chat = FakeChat { args: a.clone(), out: Mutex::default() };
            leave_machine_stop_notice(&chat, stop_notice::StoppedTurn { session_key: "s", topic_id: "t", cause: text(&a["cause"]), answered_message_id: text(&a["answered"]) });
            let out = chat.out.lock().unwrap_or_else(|p| p.into_inner()).clone();
            Value::Array(out)
        }
        "store" => store_ops(a).await,
        "normalizeSetting" => to(settings::normalize_machine_health_setting(t)),
        other => json!({ "unknownFn": other }),
    }
}

#[tokio::main]
async fn main() {
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(request) = serde_json::from_str::<Value>(&line) else { break };
        let reply = answer(text(&request["fn"]), &request["args"]).await;
        if writeln!(out, "{}", topics_server_core::js::stringify(&reply)).and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
