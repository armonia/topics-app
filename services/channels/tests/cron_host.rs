//! A job belongs to one machine: `principale` (the main node) or `mac` (desktop-bound jobs). The same occurrence must
//! never run on two machines, and never on none, also while the main role moves from one machine to the other.
//! Without a valid role a machine runs nothing.
use chrono::{DateTime, Utc};
use jarvis_channels::cron::{expand_home_with, for_role, HostState, Job, Role, RoleSource, Run, Schedule, Scheduler};
use jarvis_channels::host_role::{parse_state, Decision};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store;
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

fn job(id: &str, host: Option<&str>) -> Job {
    Job {
        id: id.into(),
        name: id.into(),
        paused: false,
        schedule: Schedule::Every { minutes: 60 },
        run: Run::Command { argv: vec!["true".into()], cwd: None, env: HashMap::new(), timeout_seconds: None, input: None },
        deliver: None,
        host: host.map(String::from),
        host_reason: None,
    }
}

fn jobs() -> Vec<Job> {
    vec![job("punto", None), job("brief", Some("principale")), job("backup", Some("mac")), job("promemoria", Some("mac")), job("hub", None)]
}

fn tmp(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("cron-host-{tag}-{}-{}", std::process::id(), store::now_ms()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// A scheduler of one simulated machine, with its own database and its own service folder.
fn machine(dir: &Path) -> Arc<Scheduler> {
    let db = store::open(":memory:").unwrap();
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let q = TurnQueue::new(db.clone(), Arc::clone(&outbox), TurnConfig { cmd: vec!["true".into()], max_seconds: 5 }, Rules::default());
    let sch = Scheduler::new(db, outbox, q);
    sch.set_role(RoleSource::file(dir));
    *sch.handover.lock().unwrap() = (Duration::from_millis(2500), Duration::from_millis(20));
    sch
}

fn role_file(dir: &Path, role: &str, before: &str, since: DateTime<Utc>, epoch: u64) {
    let tmp = dir.join("host-role.tmp");
    std::fs::write(&tmp, serde_json::json!({"role": role, "before": before, "since": since.to_rfc3339(), "epoch": epoch}).to_string()).unwrap();
    std::fs::rename(tmp, dir.join("host-role")).unwrap();
}

async fn at(t: DateTime<Utc>) {
    if let Ok(d) = (t - Utc::now()).to_std() {
        tokio::time::sleep(d).await;
    }
}

/// Two machines, one cutover moving `principale` from A to B (and `mac` from B to A). The cutover writes A's file
/// first and B's file 300 ms later, both with the same `since`, an instant both writes precede. Each machine checks every occurrence a bit late, with a
/// different lag, through the real `Scheduler::owns` that re-reads its `host-role` file. Every occurrence of every
/// job, before, during and after the cutover, runs on exactly one machine.
#[tokio::test]
async fn during_a_cutover_an_occurrence_runs_never_on_both_and_never_on_none() {
    skip_if_overridden();
    let (da, db) = (tmp("a"), tmp("b"));
    let t0 = Utc::now();
    let cut = t0 + chrono::Duration::milliseconds(800);
    std::fs::write(da.join("host-role"), r#"{"role":"principale","epoch":1}"#).unwrap();
    std::fs::write(db.join("host-role"), r#"{"role":"mac","epoch":1}"#).unwrap();
    let (a, b) = (machine(&da), machine(&db));
    let (da2, db2) = (da.clone(), db.clone());
    // the cutover names an instant a little in the future and writes it on both machines before it comes,
    // the old main node first
    let writer = tokio::spawn(async move {
        at(cut - chrono::Duration::milliseconds(500)).await;
        role_file(&da2, "mac", "principale", cut, 2);
        at(cut - chrono::Duration::milliseconds(200)).await;
        role_file(&db2, "principale", "mac", cut, 2);
    });
    // occurrences every 100 ms from well before to well after the cutover, for a principale and a mac job
    let mut checks = vec![];
    for (host, j) in [("principale", job("main", None)), ("mac", job("desk", Some("mac")))] {
        for k in 0..20 {
            let due = t0 + chrono::Duration::milliseconds(100 * k);
            for (name, m, lag) in [("A", Arc::clone(&a), 30), ("B", Arc::clone(&b), 70)] {
                let j = j.clone();
                checks.push(tokio::spawn(async move {
                    at(due + chrono::Duration::milliseconds(lag)).await;
                    (host, due, name, m.owns(&j, due).await)
                }));
            }
        }
    }
    let mut runs: HashMap<(&str, DateTime<Utc>), Vec<&str>> = HashMap::new();
    for c in checks {
        let (host, due, name, ran) = c.await.unwrap();
        let e = runs.entry((host, due)).or_default();
        if ran {
            e.push(name);
        }
    }
    writer.await.unwrap();
    assert_eq!(runs.len(), 40);
    for ((host, due), who) in &runs {
        assert_eq!(who.len(), 1, "{host} occurrence at +{} ms ran on {who:?}", (*due - t0).num_milliseconds());
        let expected = match (*host, *due < cut) {
            ("principale", true) | ("mac", false) => "A",
            _ => "B",
        };
        assert_eq!(who[0], expected, "{host} at +{} ms", (*due - t0).num_milliseconds());
    }
}

/// No file in a folder that has been through a handoff, an empty or unknown role, an empty `JARVIS_HOST_ROLE`: the
/// machine runs nothing, on every OS.
#[tokio::test]
async fn a_machine_without_a_valid_role_runs_nothing() {
    for content in [None, Some(""), Some("any"), Some("Principale"), Some("{\"role\":\"boh\"}")] {
        let d = tmp("closed");
        match content {
            Some(c) => std::fs::write(d.join("host-role"), c).unwrap(),
            None => std::fs::write(d.join("handoff-out"), "").unwrap(),
        }
        let m = machine(&d);
        *m.handover.lock().unwrap() = (Duration::from_millis(50), Duration::from_millis(10));
        for j in jobs() {
            assert!(!m.owns(&j, Utc::now()).await, "{content:?} ran {}", j.id);
        }
    }
    assert_eq!(parse_state("   ").role, Role::Closed, "an empty JARVIS_HOST_ROLE is not a role");
}

/// A file put back with a lower epoch than one already seen closes the machine instead of moving the role back.
#[test]
fn a_stale_epoch_closes() {
    let d = tmp("epoch");
    let src = RoleSource::file(&d);
    std::fs::write(d.join("host-role"), r#"{"role":"principale","epoch":5}"#).unwrap();
    assert_eq!(src.read().role, Role::Principale);
    std::fs::write(d.join("host-role"), r#"{"role":"principale","epoch":4}"#).unwrap();
    assert_eq!(src.read().role, Role::Closed);
}

/// These tests drive the role through files in a temporary folder, in this process: a `JARVIS_HOST_ROLE` inherited
/// from the shell would win over the files and decide for them. That is a red, never a silent green skip.
fn skip_if_overridden() -> bool {
    let set = std::env::var("JARVIS_HOST_ROLE").is_ok_and(|v| !v.trim().is_empty());
    assert!(!set, "JARVIS_HOST_ROLE is set in the test environment: it overrides the files these tests drive, unset it");
    false
}

/// `JARVIS_HOST_ROLE`, set and not empty, wins over the folder's files; empty, it is ignored and the file decides.
/// Measured on the binary with the variable in its own environment (the in-process tests refuse to run with it).
#[test]
fn the_env_override_wins_over_the_role_file_and_an_empty_one_is_ignored() {
    let d = tmp("envrole");
    std::fs::write(d.join("host-role"), r#"{"role":"principale","epoch":3}"#).unwrap();
    std::fs::write(d.join("host-role-floor"), "3").unwrap();
    let role = |v: Option<&str>| {
        let mut c = std::process::Command::new(BIN);
        c.arg("host-role").env("JARVIS_CHANNELS_HOME", &d).env_remove("JARVIS_HOST_ROLE");
        if let Some(v) = v {
            c.env("JARVIS_HOST_ROLE", v);
        }
        let out = c.output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        serde_json::from_slice::<serde_json::Value>(&out.stdout).unwrap()["role"].as_str().unwrap().to_string()
    };
    assert_eq!(role(None), "principale", "no variable: the file decides");
    assert_eq!(role(Some("mac")), "mac", "the variable wins over the file");
    assert_eq!(role(Some("  ")), "principale", "an empty variable is ignored");
}

/// A folder set up before roles existed: no `host-role`, no handoff trace. The new binary must keep doing everything
/// there instead of stopping in silence; `cutover-done` (an older, unrelated migration) is not a handoff trace.
#[tokio::test]
async fn a_legacy_single_machine_without_a_role_file_runs_everything() {
    if skip_if_overridden() {
        return;
    }
    let d = tmp("legacy");
    std::fs::write(d.join("cutover-done"), "").unwrap();
    let st = RoleSource::file(&d).read();
    assert_eq!(st.role, Role::All, "{st:?}");
    assert_eq!(st.why, jarvis_channels::host_role::LEGACY_NOTE, "the implicit role says so");
    let m = machine(&d);
    for j in jobs() {
        assert!(m.owns(&j, Utc::now()).await, "legacy machine skipped {}", j.id);
    }
}

/// Any trace of a handoff turns a missing `host-role` from legacy into a fault: closed.
#[test]
fn a_missing_role_file_after_a_handoff_closes() {
    if skip_if_overridden() {
        return;
    }
    for trace in jarvis_channels::host_role::HANDOFF_TRACES {
        let d = tmp(&format!("trace-{trace}"));
        std::fs::write(d.join(trace), "1").unwrap();
        let st = RoleSource::file(&d).read();
        assert_eq!(st.role, Role::Closed, "{trace}: {st:?}");
        assert!(st.why.contains(trace), "{trace}: {}", st.why);
    }
}

/// A file that exists but says nothing valid closes, also with no handoff trace: only a MISSING file is legacy.
#[test]
fn a_present_but_invalid_role_file_closes_without_handoff_traces() {
    if skip_if_overridden() {
        return;
    }
    for c in ["", "  \n", "Tutti", "boh", "{\"role\":\"tutti\"", "{\"epoch\":3}"] {
        let d = tmp("invalid");
        std::fs::write(d.join("host-role"), c).unwrap();
        assert_eq!(RoleSource::file(&d).read().role, Role::Closed, "{c:?}");
    }
}

/// The restart: a NEW `RoleSource` (a new process, nothing in memory) on a folder whose `host-role-floor` says 5.
/// An old `tutti` with epoch 3 put back runs no main job; a bare `tutti` (no epoch) runs nothing; epoch 5 runs.
#[tokio::test]
async fn after_a_restart_the_floor_on_disk_keeps_a_stale_role_closed() {
    if skip_if_overridden() {
        return;
    }
    let restarted = |role: &str, floor: &str| {
        let d = tmp("floor");
        std::fs::write(d.join("host-role-floor"), floor).unwrap();
        std::fs::write(d.join("host-role"), role).unwrap();
        d
    };
    let d = restarted(r#"{"role":"tutti","epoch":3}"#, "5\n");
    let st = RoleSource::file(&d).read();
    assert_eq!(st.role, Role::Closed, "{st:?}");
    assert!(st.why.contains("3") && st.why.contains("5"), "{}", st.why);
    assert!(matches!(st.decide(None, Utc::now()), Decision::Closed(_)), "no main job on a stale restore");
    let m = machine(&d);
    *m.handover.lock().unwrap() = (Duration::from_millis(50), Duration::from_millis(10));
    for j in jobs() {
        assert!(!m.owns(&j, Utc::now()).await, "stale restore ran {}", j.id);
    }

    for bare in ["tutti", r#"{"role":"tutti"}"#] {
        let st = RoleSource::file(&restarted(bare, "5")).read();
        assert_eq!(st.role, Role::Closed, "{bare}: a role without epoch while a floor exists");
    }
    for bad in ["", "cinque", "-1", "5.0"] {
        let st = RoleSource::file(&restarted(r#"{"role":"tutti","epoch":9}"#, bad)).read();
        assert_eq!(st.role, Role::Closed, "unreadable floor {bad:?} closes");
    }

    let st = RoleSource::file(&restarted(r#"{"role":"tutti","epoch":5}"#, "5")).read();
    assert_eq!(st.role, Role::All);
    assert_eq!(st.decide(None, Utc::now()), Decision::Run, "epoch equal to the floor runs");
}

/// The effective minimum is the larger of memory and floor: memory 7 beats floor 5 within one process.
#[test]
fn the_effective_minimum_is_the_larger_of_memory_and_floor() {
    if skip_if_overridden() {
        return;
    }
    let d = tmp("max");
    std::fs::write(d.join("host-role-floor"), "5").unwrap();
    let src = RoleSource::file(&d);
    std::fs::write(d.join("host-role"), r#"{"role":"principale","epoch":7}"#).unwrap();
    assert_eq!(src.read().role, Role::Principale);
    std::fs::write(d.join("host-role"), r#"{"role":"principale","epoch":6}"#).unwrap();
    assert_eq!(src.read().role, Role::Closed, "6 is above the floor but below what this process saw");
}

/// `host: "Mac"` is neither word: it is reported once in the log and never runs, also on a machine that runs all.
#[tokio::test]
async fn a_miscased_host_warns_and_does_not_run() {
    let d = tmp("bad");
    std::fs::write(d.join("host-role"), "tutti").unwrap();
    let m = machine(&d);
    let j = job("typo", Some("Mac"));
    assert!(!m.owns(&j, Utc::now()).await);
    assert!(!m.owns(&j, Utc::now()).await);
    let n: i64 = m.db.lock().unwrap().query_row("SELECT count(*) FROM log WHERE what = 'cron_host_sconosciuto'", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1, "warned once, not silent");
    assert_eq!(HostState::fixed(Role::All).decide(Some("Mac"), Utc::now()), Decision::BadHost("Mac".into()));
}

/// Listing: the sets of the two roles are disjoint, cover every job, and an absent host is `principale`.
#[test]
fn listing_sets_are_disjoint_and_cover_everything() {
    let ids = |r| for_role(jobs(), &HostState::fixed(r)).into_iter().map(|j| j.id).collect::<HashSet<_>>();
    let (main, mac) = (ids(Role::Principale), ids(Role::Mac));
    assert!(main.is_disjoint(&mac));
    assert_eq!(main.union(&mac).count(), jobs().len());
    assert!(main.contains("punto") && main.contains("hub"), "absent host means principale");
    assert!(ids(Role::Closed).is_empty());
}

fn cli(home: &Path, args: &[&str]) -> std::process::Output {
    std::process::Command::new(BIN).args(args).env("JARVIS_CHANNELS_HOME", home).env_remove("JARVIS_HOST_ROLE").output().unwrap()
}

/// `jc cron-list` (and `cron list --all --json`) on the main node shows only its jobs, on the Mac only the Mac's,
/// with no role file after a handoff nothing; `cron run` of a job of the other machine is refused.
#[test]
fn cron_list_on_each_machine_shows_only_its_jobs() {
    let home = tmp("list");
    std::fs::write(home.join("jobs.json"), serde_json::to_string(&jobs()).unwrap()).unwrap();
    let listed = |args: &[&str]| -> HashSet<String> {
        let o = cli(&home, args);
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        let v: serde_json::Value = serde_json::from_slice(&o.stdout).unwrap();
        v["jobs"].as_array().unwrap().iter().map(|j| j["id"].as_str().unwrap().to_string()).collect()
    };
    let set = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<HashSet<_>>();
    assert_eq!(listed(&["cron-list"]).len(), jobs().len(), "no role file and no handoff: a legacy single machine lists everything");
    std::fs::write(home.join("handoff-out"), "").unwrap();
    assert!(listed(&["cron-list"]).is_empty(), "no role file after a handoff: nothing");
    std::fs::write(home.join("host-role"), "principale").unwrap();
    assert_eq!(listed(&["cron-list"]), set(&["punto", "brief", "hub"]));
    assert_eq!(listed(&["cron", "list", "--all", "--json"]), set(&["punto", "brief", "hub"]));
    assert!(!cli(&home, &["cron", "run", "backup"]).status.success(), "a mac job is not started on the main node");
    std::fs::write(home.join("host-role"), "mac").unwrap();
    assert_eq!(listed(&["cron-list"]), set(&["backup", "promemoria"]));
}

#[test]
fn role_parsing_and_host_field_roundtrip() {
    assert_eq!(Role::parse("principale"), Some(Role::Principale));
    assert_eq!(Role::parse("mac"), Some(Role::Mac));
    assert_eq!(Role::parse("Principale"), None, "exact words only");
    let old: Vec<Job> = serde_json::from_str(r#"[{"id":"a","name":"a","paused":false,"schedule":{"kind":"every","minutes":5},"run":{"kind":"agent","prompt":"x"},"deliver":null}]"#).unwrap();
    assert_eq!(old[0].host, None, "an old jobs.json without host still loads");
    assert!(!serde_json::to_string(&old[0]).unwrap().contains("host"));
}

/// The scheduler expands the home everywhere the migration writes it: argv elements, cwd, env (PATH), input.
#[test]
fn home_is_expanded_where_the_migration_writes_it() {
    let h = "/srv/u";
    assert_eq!(expand_home_with("$HOME/bin/x", h), "/srv/u/bin/x");
    assert_eq!(expand_home_with("--dir=${HOME}/a", h), "--dir=/srv/u/a");
    assert_eq!(expand_home_with("$HOME/bin:$HOME/.local/bin:/usr/bin", h), "/srv/u/bin:/srv/u/.local/bin:/usr/bin");
    assert_eq!(expand_home_with("~", h), h);
    assert_eq!(expand_home_with("~/x", h), "/srv/u/x");
    assert_eq!(expand_home_with("~other/x", h), "~other/x");
    assert_eq!(expand_home_with("$HOMEBREW_PREFIX/x", h), "$HOMEBREW_PREFIX/x");
    assert_eq!(expand_home_with("/usr/bin/x", h), "/usr/bin/x");
}

/// End to end: a job written the way the migration writes it ($HOME in argv[1], in PATH, in cwd and in stdin) runs
/// through the real scheduler with a different HOME and sees that machine's paths.
#[tokio::test]
async fn a_migrated_command_sees_this_machines_home() {
    let home = std::env::var("HOME").unwrap();
    let work = PathBuf::from(&home).join(format!(".cron-host-e2e-{}", std::process::id()));
    std::fs::create_dir_all(&work).unwrap();
    let rel = work.strip_prefix(&home).unwrap().display().to_string();
    let out = work.join("out.txt");
    let script = format!("printf '%s|%s|%s|' \"$1\" \"$PATH\" \"$(pwd)\" > \"$HOME/{rel}/out.txt\"; cat >> \"$HOME/{rel}/out.txt\"");
    let mut env = HashMap::new();
    env.insert("PATH".to_string(), "$HOME/bin:/usr/bin:/bin".to_string());
    let mut j = job("e2e", None);
    j.run = Run::Command {
        argv: vec!["/bin/sh".into(), "-c".into(), script, "sh".into(), format!("$HOME/{rel}/arg")],
        cwd: Some(format!("$HOME/{rel}")),
        env,
        timeout_seconds: Some(20),
        input: Some(format!("in=$HOME/{rel}")),
    };
    let d = tmp("e2e");
    let db = store::open(d.join("channels.sqlite").to_str().unwrap()).unwrap();
    let outbox = Arc::new(Outbox::new(db.clone(), HashMap::new(), None));
    let q = TurnQueue::new(db.clone(), Arc::clone(&outbox), TurnConfig { cmd: vec!["true".into()], max_seconds: 5 }, Rules::default());
    let sch = Scheduler::new(db, outbox, q);
    sch.set_role(RoleSource::Fixed(HostState::fixed(Role::Principale)));
    assert!(sch.fire(&j).await);
    let got = std::fs::read_to_string(&out).unwrap_or_default();
    let w = work.display().to_string();
    assert_eq!(got, format!("{w}/arg|{home}/bin:/usr/bin:/bin|{w}|in={w}"));
    let _ = std::fs::remove_dir_all(&work);
}

/// A command job gets the secrets named in this machine's `job-secrets` as variables, resolved from the secret store
/// when it starts: the value reaches the job and no file of the data folder (run folder, spec.json, database), and a
/// secret the store does not have is absent (the job says so and exits non-zero; it is never read some other way).
#[test]
fn a_command_job_gets_its_secret_as_a_variable_and_the_value_stays_out_of_the_data_folder() {
    let home = tmp("secrets");
    let seen = std::env::temp_dir().join(format!("cron-host-secret-seen-{}", std::process::id()));
    std::fs::create_dir_all(home.join("secrets/jc-test-svc")).unwrap();
    std::fs::write(home.join("secrets/jc-test-svc/acc"), "valore-segreto-42\n").unwrap();
    std::fs::write(home.join("job-secrets"), "# test\nTEST_TOKEN jc-test-svc/acc\nMISSING_TOKEN jc-test-svc/assente\n").unwrap();
    std::fs::write(home.join("config.json"), "{\"turn\": {\"maxSeconds\": 60}}").unwrap();
    let mut j = job("sec", None);
    let script = format!("printf '%s|%s' \"$TEST_TOKEN\" \"${{MISSING_TOKEN-unset}}\" > '{}'", seen.display());
    j.run = Run::Command { argv: vec!["/bin/sh".into(), "-c".into(), script], cwd: None, env: HashMap::new(), timeout_seconds: Some(20), input: None };
    std::fs::write(home.join("jobs.json"), serde_json::to_string(&vec![j]).unwrap()).unwrap();
    let o = std::process::Command::new(BIN).args(["cron-run", "sec"]).env("JARVIS_CHANNELS_HOME", &home).env_remove("JARVIS_HOST_ROLE").env_remove("JC_SECRETS_DIR").output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(std::fs::read_to_string(&seen).unwrap_or_default(), "valore-segreto-42|unset");
    let _ = std::fs::remove_file(&seen);
    let mut stack = vec![home.clone()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap().flatten() {
            let p = e.path();
            if p.starts_with(home.join("secrets")) {
                continue;
            }
            if p.is_dir() {
                stack.push(p);
            } else {
                let b = std::fs::read(&p).unwrap_or_default();
                assert!(!b.windows(17).any(|w| w == b"valore-segreto-42"), "the secret value is in {}", p.display());
            }
        }
    }
}

/// The migration script's own tests (rules, rewrites, a realistic fixture) run with the crate's tests.
#[test]
fn migration_script_tests_pass() {
    let t = concat!(env!("CARGO_MANIFEST_DIR"), "/scripts/test_cron_host_migrate.py");
    if !Path::new(t).exists() {
        panic!("missing {t}");
    }
    let o = std::process::Command::new("python3").arg(t).output().unwrap();
    assert!(o.status.success(), "{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
}

/// `job-fire` runs a definition read from stdin with no jobs.json at all, writes the same run log row as `cron-run`,
/// and a stopped one is closed as interrupted instead of staying open.
#[test]
fn job_fire_runs_a_definition_from_stdin_without_jobs_json() {
    use std::io::Write;
    let home = tmp("jobfire");
    std::fs::write(home.join("config.json"), "{\"turn\": {\"maxSeconds\": 60}}").unwrap();
    let mut j = job("jf", None);
    j.run = Run::Command { argv: vec!["/bin/sh".into(), "-c".into(), "true".into()], cwd: None, env: HashMap::new(), timeout_seconds: Some(20), input: None };
    let mut c = std::process::Command::new(BIN).arg("job-fire").env("JARVIS_CHANNELS_HOME", &home).env_remove("JARVIS_HOST_ROLE").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().unwrap();
    c.stdin.take().unwrap().write_all(serde_json::to_string(&j).unwrap().as_bytes()).unwrap();
    let o = c.wait_with_output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(!home.join("jobs.json").exists());
    let out = std::process::Command::new(BIN).args(["cron-runs", "jf"]).env("JARVIS_CHANNELS_HOME", &home).output().unwrap();
    assert!(String::from_utf8_lossy(&out.stdout).contains("ok"), "{}", String::from_utf8_lossy(&out.stdout));
}

#[test]
fn job_fire_rejects_a_broken_definition_with_its_own_code() {
    use std::io::Write;
    let home = tmp("jobfire-bad");
    let mut c = std::process::Command::new(BIN).arg("job-fire").env("JARVIS_CHANNELS_HOME", &home).stdin(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().unwrap();
    c.stdin.take().unwrap().write_all(b"{nope").unwrap();
    assert_eq!(c.wait_with_output().unwrap().status.code(), Some(2));
}

#[test]
fn job_fire_stopped_halfway_closes_the_round_as_interrupted() {
    use std::io::Write;
    let home = tmp("jobfire-stop");
    std::fs::write(home.join("config.json"), "{\"turn\": {\"maxSeconds\": 60}}").unwrap();
    let mut j = job("jfs", None);
    j.run = Run::Command { argv: vec!["/bin/sleep".into(), "30".into()], cwd: None, env: HashMap::new(), timeout_seconds: Some(60), input: None };
    let mut c = std::process::Command::new(BIN).arg("job-fire").env("JARVIS_CHANNELS_HOME", &home).env_remove("JARVIS_HOST_ROLE").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().unwrap();
    c.stdin.take().unwrap().write_all(serde_json::to_string(&j).unwrap().as_bytes()).unwrap();
    std::thread::sleep(std::time::Duration::from_secs(3));
    unsafe { libc::kill(c.id() as i32, libc::SIGTERM) };
    assert_eq!(c.wait().unwrap().code(), Some(143));
    let out = std::process::Command::new(BIN).args(["cron-runs", "jfs"]).env("JARVIS_CHANNELS_HOME", &home).output().unwrap();
    assert!(String::from_utf8_lossy(&out.stdout).contains("interrotto"), "{}", String::from_utf8_lossy(&out.stdout));
}
