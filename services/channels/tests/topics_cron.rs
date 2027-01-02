// `cron-list` and `cron add|enable|disable|rm` across the two engines, against a fake Topics that keeps its jobs in memory.
// A home with no Topics address behaves as before: that is covered by tests/compat.rs, which never sets one.
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::{Arc, Mutex};

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

/// The answer of Topics to a job its reviewer doubts.
fn keep_doubtful_off(job: &mut Value) {
    if job["name"] == "Dubbio" {
        job["enabled"] = json!(false);
        job["waitsForSwitchOn"] = json!(true);
        job["waitsBecause"] = json!("the reviewer: it puts the site online");
    }
}

fn fake_topics() -> (String, Arc<Mutex<Vec<Value>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let jobs: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let state = Arc::clone(&jobs);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 8192];
            loop {
                let n = stream.read(&mut chunk).unwrap_or(0);
                buf.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&buf).to_string();
                let Some((head, body)) = text.split_once("\r\n\r\n") else {
                    if n == 0 { break } else { continue }
                };
                let len = head.to_lowercase().split("content-length:").nth(1).and_then(|s| s.lines().next()).and_then(|s| s.trim().parse::<usize>().ok()).unwrap_or(0);
                if body.len() >= len || n == 0 {
                    break;
                }
            }
            let text = String::from_utf8_lossy(&buf).to_string();
            let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
            let first = head.lines().next().unwrap_or("").to_string();
            let mut it = first.split(' ');
            let (method, path) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
            let body: Value = serde_json::from_str(body).unwrap_or(Value::Null);
            let mut list = state.lock().unwrap();
            let id = path.strip_prefix("/api/scheduled-jobs/").map(|r| r.split('/').next().unwrap_or("").to_string());
            let (code, reply) = match (method, path, id) {
                ("GET", "/api/scheduled-jobs", _) => ("200 OK", json!({"jobs": *list})),
                ("POST", "/api/scheduled-jobs", _) => {
                    let mut j = body.clone();
                    keep_doubtful_off(&mut j);
                    j["shadow"] = json!(false);
                    j["lastRun"] = Value::Null;
                    list.push(j.clone());
                    ("201 Created", j)
                }
                ("PATCH", _, Some(id)) => match list.iter_mut().find(|j| j["id"] == id) {
                    Some(j) => {
                        for (k, v) in body.as_object().unwrap() {
                            j[k] = v.clone();
                        }
                        keep_doubtful_off(j);
                        ("200 OK", j.clone())
                    }
                    None => ("404 Not Found", json!({"error": "Job not found."})),
                },
                ("DELETE", _, Some(id)) => {
                    list.retain(|j| j["id"] != id);
                    ("200 OK", json!({"ok": true}))
                }
                ("GET", p, Some(id)) if p.split('?').next().unwrap_or("").ends_with("/runs") => {
                    let _ = id;
                    ("200 OK", json!({"runs": [{"status": "ok", "startedAt": "2026-12-04T09:00:00.000Z", "finishedAt": "2026-12-04T09:00:03.000Z", "stdout": "fatto"}]}))
                }
                _ => ("404 Not Found", json!({"error": "no"})),
            };
            let body = reply.to_string();
            let _ = write!(stream, "HTTP/1.1 {code}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        }
    });
    (url, jobs)
}

fn home(tag: &str) -> PathBuf {
    let h = std::env::temp_dir().join(format!("topics-cron-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&h);
    std::fs::create_dir_all(&h).unwrap();
    std::fs::write(h.join("host-role"), "tutti").unwrap();
    std::fs::write(h.join("config.json"), json!({"turno": {"cmd": ["true"], "maxSeconds": 5}, "channels": {"whatsapp": {"store": "-"}}}).to_string()).unwrap();
    std::fs::write(h.join("jobs.json"), json!([
        {"id": "file-only", "name": "Del file", "paused": false, "schedule": {"kind": "every", "minutes": 30}, "run": {"kind": "command", "argv": [BIN, "echo", "x"]}, "deliver": Value::Null},
        {"id": "clock-1", "name": "Con consegna", "paused": true, "schedule": {"kind": "cron", "expr": "0 9 * * *", "tz": "local"}, "run": {"kind": "command", "argv": [BIN, "echo", "x"]}, "deliver": {"channel": "whatsapp", "chat": "principale"}}
    ]).to_string()).unwrap();
    h
}

fn run(home: &Path, url: &str, args: &[&str]) -> Output {
    Command::new(BIN).args(args).env("JARVIS_CHANNELS_HOME", home).env("JC_TOPICS_URL", url).env("TZ", "Europe/Rome").output().unwrap() // tz-fixed: test
}

fn out(o: &Output) -> String {
    assert!(o.status.success(), "uscito {}: {}", o.status, String::from_utf8_lossy(&o.stderr));
    String::from_utf8_lossy(&o.stdout).to_string()
}

fn listing(home: &Path, url: &str) -> Vec<Value> {
    let v: Value = serde_json::from_str(&out(&run(home, url, &["cron-list"]))).unwrap();
    v["jobs"].as_array().unwrap().clone()
}

fn topic_job(id: &str, name: &str, enabled: bool) -> Value {
    json!({"id": id, "name": name, "enabled": enabled, "shadow": false, "schedule": {"kind": "cron", "expr": "0 8 * * *", "tz": "local"},
        "action": {"kind": "command", "argv": ["/bin/true"]}, "deliver": Value::Null, "nextRunAt": "2026-12-05T07:00:00.000Z", "lastRun": Value::Null})
}

#[test]
fn list_merges_both_engines_without_listing_a_clock_twice() {
    let (url, jobs) = fake_topics();
    let h = home("list");
    {
        let mut l = jobs.lock().unwrap();
        l.push(topic_job("native-1", "Solo Topics", true));
        l.push(topic_job("clock-1", "Con consegna", true));
        let mut shadow = topic_job("shadow-1", "Ombra", true);
        shadow["shadow"] = json!(true);
        l.push(shadow);
    }
    let l = listing(&h, &url);
    let ids: Vec<&str> = l.iter().map(|j| j["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["file-only", "clock-1", "native-1"], "{ids:?}");
    let clock = l.iter().find(|j| j["id"] == "clock-1").unwrap();
    assert_eq!(clock["enabled"], true, "the clock decides, the paused definition does not");
    assert_eq!(clock["delivery"]["mode"], "announce", "delivery still comes from the definition");
    assert_eq!(l.iter().find(|j| j["id"] == "native-1").unwrap()["source"], "topics");
}

#[test]
fn list_survives_an_unreachable_topics_and_says_so() {
    let h = home("down");
    let o = run(&h, "http://127.0.0.1:1", &["cron-list"]);
    let v: Value = serde_json::from_str(&out(&o)).unwrap();
    assert_eq!(v["jobs"].as_array().unwrap().len(), 2);
    assert!(v["topicsError"].is_string());
}

#[test]
fn add_silent_command_is_native_and_with_delivery_is_a_paused_definition_plus_a_clock() {
    let (url, jobs) = fake_topics();
    let h = home("add");
    let a = out(&run(&h, &url, &["cron", "add", "--name", "Muto", "--every", "10m", "--command-argv", "[\"/bin/true\"]"]));
    let native_id = serde_json::from_str::<Value>(&a).unwrap()["id"].as_str().unwrap().to_string();
    let b = out(&run(&h, &url, &["cron", "add", "--name", "Consegna", "--cron", "0 9 * * *", "--command-argv", "[\"/bin/true\"]", "--channel", "whatsapp"]));
    let clock_id = serde_json::from_str::<Value>(&b).unwrap()["id"].as_str().unwrap().to_string();
    let file: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(h.join("jobs.json")).unwrap()).unwrap();
    assert!(file.iter().all(|j| j["id"] != native_id.as_str()), "a native job must not be written in the file");
    let def = file.iter().find(|j| j["id"] == clock_id.as_str()).expect("the definition stays in the file");
    assert_eq!(def["paused"], true);
    let l = jobs.lock().unwrap();
    let clock = l.iter().find(|j| j["id"] == clock_id.as_str()).unwrap();
    assert_eq!((&clock["action"]["argv"][1], &clock["action"]["argv"][2]), (&json!("job-fire"), &Value::Null));
    let sent: Value = serde_json::from_str(clock["action"]["stdin"].as_str().unwrap()).unwrap();
    for part in ["id", "name", "schedule", "run", "deliver"] {
        assert_eq!(sent[part], def[part], "{part}: Topics is given the definition of the file");
    }
    assert_eq!(clock["policy"]["repeatable"], false);
    assert_eq!(l.iter().find(|j| j["id"] == native_id.as_str()).unwrap()["action"]["argv"], json!(["/bin/true"]));
}

// @covers CRONRPC-01
#[test]
fn add_fails_without_writing_a_job_when_configured_topics_is_unreachable() {
    let h = home("unreachable-add");
    let file = h.join("jobs.json");
    let before = std::fs::read(&file).unwrap();
    let o = run(&h, "http://127.0.0.1:1", &["cron", "add", "--name", "Reminder", "--every", "10m", "--message", "Check"]);
    assert_eq!(o.status.code(), Some(1));
    assert!(o.stdout.is_empty());
    assert!(String::from_utf8_lossy(&o.stderr).contains("Topics"));
    assert_eq!(std::fs::read(file).unwrap(), before);
}

// @covers CRONRPC-01
#[test]
fn enable_keeps_the_legacy_definition_paused_when_its_clock_cannot_be_checked() {
    let h = home("unreachable-enable");
    let file = h.join("jobs.json");
    let before = std::fs::read(&file).unwrap();
    for args in [&["cron", "enable", "clock-1"][..], &["cron", "edit", "clock-1", "--enable"]] {
        let o = run(&h, "http://127.0.0.1:1", args);
        assert_eq!(o.status.code(), Some(1), "{args:?}");
        assert_eq!(std::fs::read(&file).unwrap(), before);
    }
}

#[test]
fn enable_disable_rm_act_where_the_job_lives() {
    let (url, jobs) = fake_topics();
    let h = home("switch");
    {
        let mut l = jobs.lock().unwrap();
        l.push(topic_job("native-1", "Solo Topics", true));
        l.push(topic_job("clock-1", "Con consegna", false));
    }
    out(&run(&h, &url, &["cron", "disable", "native-1"]));
    assert_eq!(jobs.lock().unwrap()[0]["enabled"], false);
    // the clock is switched, the definition in the file stays paused
    out(&run(&h, &url, &["cron", "enable", "clock-1"]));
    assert_eq!(jobs.lock().unwrap()[1]["enabled"], true);
    let file: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(h.join("jobs.json")).unwrap()).unwrap();
    assert_eq!(file.iter().find(|j| j["id"] == "clock-1").unwrap()["paused"], true);
    // a file-only job is still handled in the file
    out(&run(&h, &url, &["cron", "disable", "file-only"]));
    assert_eq!(jobs.lock().unwrap().len(), 2);
    let file: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(h.join("jobs.json")).unwrap()).unwrap();
    assert_eq!(file.iter().find(|j| j["id"] == "file-only").unwrap()["paused"], true);
    // rm of a clock removes both halves, rm of a native job only the Topics one
    out(&run(&h, &url, &["cron", "rm", "clock-1"]));
    out(&run(&h, &url, &["cron", "rm", "native-1"]));
    assert!(jobs.lock().unwrap().is_empty());
    let file: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(h.join("jobs.json")).unwrap()).unwrap();
    assert_eq!(file.len(), 1);
}

#[test]
fn runs_of_a_native_job_come_from_topics() {
    let (url, jobs) = fake_topics();
    let h = home("runs");
    jobs.lock().unwrap().push(topic_job("native-1", "Solo Topics", true));
    let v: Value = serde_json::from_str(&out(&run(&h, &url, &["cron", "runs", "native-1"]))).unwrap();
    assert_eq!(v["entries"][0]["status"], "ok");
    assert_eq!(v["entries"][0]["durationMs"], 3000);
}

#[test]
fn cron_runs_command_reads_native_runs_from_topics() {
    let (url, jobs) = fake_topics();
    let h = home("runs-cli");
    jobs.lock().unwrap().push(topic_job("native-2", "Solo Topics", true));
    let v: Value = serde_json::from_str(&out(&run(&h, &url, &["cron-runs", "native-2", "5"]))).unwrap();
    assert_eq!(v["entries"][0]["status"], "ok");
}

#[test]
fn add_with_a_host_is_a_clock_even_when_silent() {
    let (url, jobs) = fake_topics();
    let h = home("add-host");
    let a = out(&run(&h, &url, &["cron", "add", "--name", "Sul Mac", "--every", "10m", "--command-argv", "[\"/bin/true\"]", "--host", "mac", "--host-reason", "Keychain"]));
    let id = serde_json::from_str::<Value>(&a).unwrap()["id"].as_str().unwrap().to_string();
    let file: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(h.join("jobs.json")).unwrap()).unwrap();
    let def = file.iter().find(|j| j["id"] == id.as_str()).expect("a host job keeps its definition in the file");
    assert_eq!((def["paused"].clone(), def["host"].as_str()), (json!(true), Some("mac")));
    let l = jobs.lock().unwrap();
    let clock = l.iter().find(|j| j["id"] == id.as_str()).unwrap();
    assert_eq!(clock["action"]["argv"][1], "cron-run");
}

#[test]
fn the_job_timeout_reaches_the_topics_clock() {
    let (url, jobs) = fake_topics();
    let h = home("add-timeout");
    let id_of = |o: Output| serde_json::from_str::<Value>(&out(&o)).unwrap()["id"].as_str().unwrap().to_string();
    let native = id_of(run(&h, &url, &["cron", "add", "--name", "Muto lungo", "--every", "10m", "--command-argv", "[\"/bin/true\"]", "--timeout-seconds", "12000"]));
    let clock = id_of(run(&h, &url, &["cron", "add", "--name", "Sul Mac lungo", "--every", "10m", "--command-argv", "[\"/bin/true\"]", "--host", "mac", "--host-reason", "repo locale", "--timeout-seconds", "12000"]));
    let plain = id_of(run(&h, &url, &["cron", "add", "--name", "Sul Mac", "--every", "10m", "--command-argv", "[\"/bin/true\"]", "--host", "mac", "--host-reason", "repo locale"]));
    let l = jobs.lock().unwrap();
    let limit = |id: &str| l.iter().find(|j| j["id"] == id).unwrap()["action"]["timeoutSec"].clone();
    assert_eq!(limit(&native), json!(12000), "a native job runs as long as it asked");
    assert_eq!(limit(&clock), json!(15900), "the clock outlives the run it starts");
    assert_eq!(limit(&plain), json!(7500), "without a limit nothing changes");
}

fn definition(home: &Path, id: &str) -> Value {
    let file: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(home.join("jobs.json")).unwrap()).unwrap();
    file.into_iter().find(|j| j["id"] == id).unwrap()
}

/// A home whose jobs are the recorded ones, with their Topics copies: off and running here, on and paused here, here alone.
fn recorded_home(tag: &str) -> (PathBuf, String, Arc<Mutex<Vec<Value>>>, Vec<Value>) {
    let recorded: Value = serde_json::from_str(include_str!("../../../tests/fixtures/jarvis-cron-list.json")).unwrap();
    let want = recorded["cli"]["jobs"].as_array().unwrap().clone();
    let (url, jobs) = fake_topics();
    let h = home(tag);
    let file: Vec<Value> = want.iter().map(|j| {
        let own = if j["source"] == "clock" { &j["engineEnabled"] } else { &j["enabled"] };
        json!({"id": j["id"], "name": j["name"], "paused": *own != true, "schedule": j["schedule"], "run": {"kind": "command", "argv": [BIN, "echo", "x"]},
            "deliver": {"channel": "whatsapp", "chat": "principale"}})
    }).collect();
    std::fs::write(h.join("jobs.json"), json!(file).to_string()).unwrap();
    for j in want.iter().filter(|j| j["source"] == "clock") {
        let mut t = topic_job(j["id"].as_str().unwrap(), j["name"].as_str().unwrap(), j["enabled"] == true);
        t["schedule"] = j["schedule"].clone();
        t["nextRunAt"] = if j["enabled"] == true { json!("2026-12-29T19:30:00.000Z") } else { Value::Null };
        jobs.lock().unwrap().push(t);
    }
    (h, url, jobs, want)
}

// @covers AUTO-06
#[test]
fn the_list_has_the_shape_the_panel_was_recorded_with() {
    let (h, url, _jobs, want) = recorded_home("recorded");
    let got = listing(&h, &url);
    let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<std::collections::BTreeSet<_>>();
    for (g, w) in got.iter().zip(&want) {
        assert_eq!(keys(g), keys(w), "{}", w["id"]);
        assert_eq!(keys(&g["state"]), keys(&w["state"]), "{}", w["id"]);
        for field in ["id", "name", "enabled", "engineEnabled", "source", "schedule"] {
            assert_eq!(g[field], w[field], "{} {field}", w["id"]);
        }
        assert_eq!(g["state"]["nextRunAtMs"].is_null(), w["state"]["nextRunAtMs"].is_null(), "{}: the next start of whoever runs it", w["id"]);
    }
    assert_eq!(got.len(), want.len());
}

// @covers AUTO-06
#[test]
fn disable_stops_a_job_running_here_and_enable_never_starts_its_second_engine() {
    let (h, url, jobs, _) = recorded_home("both");
    let topics_on = |id: &str| jobs.lock().unwrap().iter().find(|j| j["id"] == id).unwrap()["enabled"] == true;
    // It runs here already: the copy in Topics stays off, and the command says so.
    for args in [&["cron", "enable", "job-sites"][..], &["cron", "edit", "job-sites", "--enable"]] {
        assert!(out(&run(&h, &url, args)).contains("due volte"), "{args:?}");
        assert!(!topics_on("job-sites"), "{args:?}");
        assert_eq!(definition(&h, "job-sites")["paused"], false);
    }
    out(&run(&h, &url, &["cron", "disable", "job-sites"]));
    assert_eq!((definition(&h, "job-sites")["paused"].clone(), topics_on("job-sites")), (json!(true), false));
    // Paused here: from now on the clock is the one engine, as for every other job of both.
    out(&run(&h, &url, &["cron", "enable", "job-sites"]));
    assert_eq!((definition(&h, "job-sites")["paused"].clone(), topics_on("job-sites")), (json!(true), true));
    // On in both: one command stops both, `edit --disable` too.
    for args in [&["cron", "disable", "job-evening"][..], &["cron", "edit", "job-evening", "--disable"]] {
        let mut file: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(h.join("jobs.json")).unwrap()).unwrap();
        file.iter_mut().find(|j| j["id"] == "job-evening").unwrap()["paused"] = json!(false);
        std::fs::write(h.join("jobs.json"), json!(file).to_string()).unwrap();
        jobs.lock().unwrap().iter_mut().find(|j| j["id"] == "job-evening").unwrap()["enabled"] = json!(true);
        out(&run(&h, &url, args));
        assert_eq!((definition(&h, "job-evening")["paused"].clone(), topics_on("job-evening")), (json!(true), false), "{args:?}");
    }
}

/// The body lives in the file, the time in Topics: one edit reaches both, a refused one neither.
/// @covers CRONCLI-01
#[test]
fn an_edit_of_a_clocked_job_reaches_both_sides_or_none() {
    let (url, topics) = fake_topics();
    let h = home("edit");
    topics.lock().unwrap().push(topic_job("clock-1", "Con consegna", true));
    out(&run(&h, &url, &["cron", "edit", "clock-1", "--command", "echo dopo", "--tz", "UTC"]));
    assert_eq!(definition(&h, "clock-1")["run"]["argv"], json!(["/bin/sh", "-lc", "echo dopo"]));
    assert_eq!(definition(&h, "clock-1")["schedule"]["tz"], "UTC");
    assert_eq!(topics.lock().unwrap()[0]["schedule"], json!({"kind": "cron", "expr": "0 8 * * *", "tz": "UTC"}), "the clock moves too");

    let before = (definition(&h, "clock-1"), topics.lock().unwrap()[0].clone());
    for extra in [["--message", "x"], ["--command", ""], ["--command-env", "non json"]] {
        let o = run(&h, &url, &[&["cron", "edit", "clock-1", "--cron", "0 7 * * *"][..], &extra[..]].concat());
        assert!(!o.status.success(), "{extra:?}");
        assert_eq!((definition(&h, "clock-1"), topics.lock().unwrap()[0].clone()), before, "{extra:?}: half an edit");
    }
}

/// The definition of a clocked job is paused in the file on purpose: `show` printed it as it was, and every job that
/// Topics starts read as paused (1 January).
/// @covers CRONCLI-01
#[test]
fn show_says_whether_a_clocked_job_really_runs() {
    let (url, topics) = fake_topics();
    let h = home("show");
    topics.lock().unwrap().push(topic_job("clock-1", "Con consegna", true));
    let show = |id: &str| serde_json::from_str::<Value>(&out(&run(&h, &url, &["cron", "show", id]))).unwrap();

    let on = show("clock-1");
    assert_eq!(on["paused"], false, "on in Topics, paused in the file: it runs");
    assert_eq!((&on["startedBy"], &on["nextRunAt"]), (&json!("Topics"), &json!("2026-12-05T07:00:00.000Z")));
    assert_eq!(on["schedule"]["expr"], "0 8 * * *", "the time is the clock's");
    let file = definition(&h, "clock-1");
    assert_eq!((&on["run"], &on["deliver"]), (&file["run"], &file["deliver"]), "the body stays the file's");
    assert_eq!(file["paused"], true, "reading changes nothing");

    topics.lock().unwrap()[0]["enabled"] = json!(false);
    let off = show("clock-1");
    assert_eq!((&off["paused"], &off["nextRunAt"]), (&json!(true), &Value::Null), "off in Topics: it does not run");

    let own = show("file-only");
    assert_eq!((&own["paused"], own.get("startedBy")), (&json!(false), None), "a job of the file alone is read as it is");
}

/// A home whose agent has a folder of its own, as an installation has.
fn agent_home(tag: &str) -> (PathBuf, String) {
    let h = home(tag);
    let folder = h.join("agent");
    std::fs::create_dir_all(&folder).unwrap();
    let folder = std::fs::canonicalize(folder).unwrap().display().to_string();
    std::fs::write(h.join("engine.json"), json!({"agents": {"main": {"workspace": folder}}}).to_string()).unwrap();
    std::fs::write(h.join("config.json"), json!({"turn": {"maxSeconds": 60}}).to_string()).unwrap();
    (h, folder)
}

fn add(home: &Path, url: &str, args: &[&str]) -> (String, Output) {
    let o = run(home, url, &[&["cron", "add"][..], args].concat());
    let id = serde_json::from_str::<Value>(&out(&o)).unwrap()["id"].as_str().unwrap().to_string();
    (id, o)
}

/// On 2 January 24 jobs of the channels waited for a person: Topics was shown a launcher with a number, started from `/`.
/// @covers PERMPOL-13
#[test]
fn a_job_is_never_sent_to_work_in_the_root_of_the_disk() {
    let (url, jobs) = fake_topics();
    let (h, folder) = agent_home("folder");
    let command = "[\"/bin/true\"]";
    for (args, want) in [
        (&["--name", "a", "--every", "10m", "--message", "ciao"][..], folder.as_str()),
        (&["--name", "b", "--every", "10m", "--command-argv", command], &folder),
        (&["--name", "c", "--every", "10m", "--command-argv", command, "--channel", "whatsapp", "--command-cwd", "/usr"], "/usr"),
        (&["--name", "d", "--every", "10m", "--command-argv", command, "--host", "mac", "--host-reason", "Keychain"], &folder),
    ] {
        let (id, _) = add(&h, &url, args);
        let l = jobs.lock().unwrap();
        assert_eq!(l.iter().find(|j| j["id"] == id.as_str()).unwrap()["action"]["cwd"], want, "{args:?}");
    }
}

/// What Topics starts is the text it was sent, in the folder it was told, whatever the file says by then.
/// @covers PERMPOL-13
#[test]
fn what_was_judged_is_what_runs() {
    let (url, jobs) = fake_topics();
    let (h, folder) = agent_home("fired");
    let (id, _) = add(&h, &url, &["--name", "Consegna", "--every", "10m", "--command", "(pwd; echo giudicato) > esito.txt", "--channel", "whatsapp"]);
    let mut file: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(h.join("jobs.json")).unwrap()).unwrap();
    file.iter_mut().find(|j| j["id"] == id.as_str()).unwrap()["run"]["argv"][2] = json!("echo cambiato > esito.txt");
    std::fs::write(h.join("jobs.json"), json!(file).to_string()).unwrap();

    let action = jobs.lock().unwrap().iter().find(|j| j["id"] == id.as_str()).unwrap()["action"].clone();
    let argv: Vec<&str> = action["argv"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
    let mut child = Command::new(argv[0]).args(&argv[1..]).current_dir(action["cwd"].as_str().unwrap()).envs(action["env"].as_object().unwrap().iter().map(|(k, v)| (k, v.as_str().unwrap())))
        .env_remove("JARVIS_HOST_ROLE").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(action["stdin"].as_str().unwrap().as_bytes()).unwrap();
    out(&child.wait_with_output().unwrap());
    assert_eq!(std::fs::read_to_string(Path::new(&folder).join("esito.txt")).unwrap(), format!("{folder}\ngiudicato\n"));
}

/// The agent that made it is the only one who can write it again: it must read that it is off, and why.
/// @covers PERMPOL-14
#[test]
fn a_job_that_topics_keeps_off_says_why() {
    let (url, _) = fake_topics();
    let (h, _) = agent_home("held");
    let (id, held) = add(&h, &url, &["--name", "Dubbio", "--every", "10m", "--message", "Metti online il sito"]);
    let said = String::from_utf8_lossy(&held.stderr).to_string();
    assert!(said.contains("FERMO") && said.contains("it puts the site online"), "{said}");
    assert!(!said.contains("--announce"), "its outcome goes nowhere: {said}");
    // switched on again it is judged again, and a silent ok would pass for a job that runs
    for args in [&["cron", "enable", &id][..], &["cron", "edit", &id, "--every", "20m"]] {
        let again = run(&h, &url, args);
        assert!(again.status.success() && String::from_utf8_lossy(&again.stderr).contains("it puts the site online"), "{args:?}");
    }
    assert!(run(&h, &url, &["cron", "disable", &id]).stderr.is_empty(), "nobody asked it on");
    let (_, away) = add(&h, &url, &["--name", "Dubbio", "--every", "10m", "--message", "Leggi le note", "--channel", "discord", "--to", "123"]);
    assert!(String::from_utf8_lossy(&away.stderr).contains("--announce"));
    for args in [["--name", "Innocuo", "--every", "10m", "--message", "Leggi le note"].as_slice(), &["--name", "Dubbio", "--disabled", "--every", "10m", "--message", "x"]] {
        let (_, quiet) = add(&h, &url, args);
        assert!(!String::from_utf8_lossy(&quiet.stderr).contains("FERMO"), "on, or asked for off: {args:?}");
    }
}
