//! The cases of Bun's `processes.*.test.ts` that concern the registry's own
//! rules, on the fake host.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use topics_server_core::rusqlite::Connection;
use topics_server_fleet::api::commands::*;
use topics_server_fleet::ports::commands::fake::FakeHost;

struct Fixture {
    dir: PathBuf,
    host: Arc<FakeHost>,
    commands: Arc<Commands>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn fixture(name: &str) -> Fixture {
    let dir = std::env::temp_dir().join(format!("fleet-commands-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let host = Arc::new(FakeHost::default());
    let commands = Commands::new(host.clone(), dir.clone());
    Fixture { dir, host, commands }
}

fn row(id: &str, cmd: Option<CommandMeta>) -> ScriptProcess {
    ScriptProcess { process_id: id.into(), script_name: id.into(), command: id.into(), started_at: "2026-01-01T00:00:00.000Z".into(), cmd, ..Default::default() }
}

fn meta(session: &str, topic: &str) -> CommandMeta {
    CommandMeta { session_key: session.into(), topic_id: Some(topic.into()), ..Default::default() }
}

fn wait_until(what: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(20);
    while !what() {
        assert!(Instant::now() < until, "timed out");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// @covers PROCESS-15
#[test]
fn a_burst_of_saves_is_one_deferred_write_and_it_lands_by_itself() {
    let f = fixture("save");
    f.commands.insert_running(row("a", None));
    for _ in 0..5 {
        f.commands.save_state();
    }
    assert!(!f.commands.persist_path().exists());
    wait_until(|| f.commands.persist_path().exists());
    f.commands.save_state();
    f.commands.flush_state();
    assert!(std::fs::read_to_string(f.commands.persist_path()).is_ok_and(|t| t.contains("\"processId\":\"a\"")));
}

#[test]
fn a_stop_failed_row_is_closed_only_once_its_process_is_gone() {
    let f = fixture("stopfailed");
    let mut dead = row("dead", Some(CommandMeta { stop_failed: Some(true), ..meta("s", "t") }));
    dead.pid = Some(99_999_999);
    let mut alive = row("alive", Some(CommandMeta { stop_failed: Some(true), ..meta("s", "t") }));
    alive.pid = Some(i64::from(std::process::id()));
    f.commands.insert_running(dead);
    f.commands.insert_running(alive);
    assert!(f.commands.settle_dead_stop_failed_commands());
    assert!(f.commands.running_rows().iter().map(|r| r.process_id.as_str()).eq(["alive"]));
}

#[test]
fn rows_the_engine_has_not_taken_survive_the_trim_and_are_told_once() {
    let f = fixture("jobs");
    f.commands.attach_router();
    for i in 0..13 {
        let id = format!("j{i}");
        let mut job = row(&id, Some(CommandMeta { origin: Some("job".into()), job: Some(JobRef { job_id: "j".into(), run_id: id.clone() }), ..Default::default() }));
        job.status = Default::default();
        f.commands.insert_running(job);
        f.commands.finish_command(&id, false);
    }
    assert_eq!(f.commands.recent_rows().len(), 13);
    let ends = Arc::new(Mutex::new(Vec::new()));
    let seen = ends.clone();
    let listener: Arc<dyn Fn(JobCommandEnd) + Send + Sync> = Arc::new(move |end| seen.lock().unwrap().push(end.run_id));
    f.commands.set_job_command_end_listener(Some(listener.clone()));
    f.commands.set_job_command_end_listener(Some(listener));
    assert_eq!(ends.lock().unwrap().len(), 13);
    f.commands.insert_running(row("x", None));
    f.commands.add_to_recent("x");
    assert_eq!(f.commands.recent_rows().len(), MAX_RECENT);
    assert!(f.commands.forgotten_end("j0").is_some());
}

/// @covers PROCESS-13
#[test]
fn a_relaunch_without_wake_goes_to_the_parent_only_for_the_same_command() {
    let f = fixture("parent");
    let mut stopped = row("server", Some(CommandMeta { stopped: Some(true), ..meta("parent", "topic-p") }));
    stopped.script_name = "serve".into();
    f.commands.insert_running(stopped);
    f.host.state().parents.insert("child".into(), "parent".into());
    let ask = |command: &str, session: &str, wake: bool| {
        f.commands.adopted_by_parent(StartCommand { command: command.into(), session_key: session.into(), topic_id: Some("topic-c".into()), wake, ..Default::default() })
    };
    let adopted = ask("serve", "child", false);
    assert_eq!((adopted.session_key.as_str(), adopted.topic_id.as_deref()), ("parent", Some("topic-p")));
    assert_eq!(ask("other", "child", false).session_key, "child");
    assert_eq!(ask("serve", "stranger", false).session_key, "stranger");
    assert_eq!(ask("serve", "child", true).session_key, "child");
}

#[test]
fn two_instances_keep_their_own_group_registry() {
    let (a, b) = (fixture("instance-a"), fixture("instance-b"));
    let group = CommandProcessGroup {
        process_id: "g".into(),
        owner_key: "o".into(),
        card_id: Some("card".into()),
        topic_id: None,
        pgid: 99_999_999,
        leader_pid: 99_999_999,
        leader_start_time: "1".into(),
        started_at: "2026-01-01T00:00:00.000Z".into(),
        retiring_at: None,
        stop_failed: None,
        extra: Default::default(),
    };
    a.commands.process_groups().register(group).unwrap();
    assert!(b.commands.process_groups().list().is_empty());
    assert_eq!(a.commands.process_groups().list().len(), usize::from(cfg!(unix)));
}

/// The first start after the update: the row holds the date `ps` told, which the clock has
/// moved since. The registry of the groups knows the command by what the kernel says.
///
/// @covers PROC-CLOCK-02
#[cfg(unix)]
#[test]
fn a_command_an_earlier_server_left_running_is_adopted_whatever_its_date_says() {
    use std::os::unix::process::CommandExt;
    let mut child = std::process::Command::new("sleep").arg("60").process_group(0).spawn().expect("sleep");
    let pid = i64::from(child.id());
    let leader = read_process_group_identity(pid).expect("the leader");
    let group = |started: &str| CommandProcessGroup {
        process_id: "left".into(),
        owner_key: "s".into(),
        card_id: None,
        topic_id: None,
        pgid: leader.pgid,
        leader_pid: pid,
        leader_start_time: started.into(),
        started_at: "2026-01-01T00:00:00.000Z".into(),
        retiring_at: None,
        stop_failed: None,
        extra: Default::default(),
    };
    for (name, started, adopted) in [("ours", leader.start_time.clone(), true), ("another", "1".into(), false)] {
        let f = fixture(&format!("date-{name}"));
        f.commands.process_groups().register(group(&started)).expect("registered");
        let mut left = row("left", None);
        left.pid = Some(pid);
        left.pid_lstart = Some("Thu Jan  1 00:00:00 1970".into());
        f.commands.insert_running(left);
        f.commands.save_state();
        f.commands.flush_state();

        let next = Commands::new(f.host.clone(), f.dir.clone());
        next.load_registry();
        let running = next.running_rows();
        assert_eq!(running.len(), usize::from(adopted), "{name}");
        // From here on it is known by the new words, and the next start needs no registry.
        if let Some(row) = running.first() {
            assert_ne!(row.pid_lstart.as_deref(), Some("Thu Jan  1 00:00:00 1970"));
            assert!(row.pid_lstart.is_some());
        }
    }
    child.kill().expect("killed");
    child.wait().expect("reaped");
}

#[cfg(unix)]
mod processes {
    use super::*;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT, updated_at TEXT);
             CREATE TABLE task_attempts (task_id TEXT, topic_id TEXT);
             INSERT INTO tasks VALUES ('card-a', 'done', 0, 'topic-a', '1'), ('card-b', 'in_progress', 0, 'topic-b', '1');
             INSERT INTO task_attempts VALUES ('card-c', 'topic-c');",
        )
        .unwrap();
        db
    }

    fn start(f: &Fixture, db: &Connection, command: &str, topic: &str) -> Started {
        let input = StartCommand { project_path: "/".into(), cwd: "/".into(), command: command.into(), session_key: "s".into(), topic_id: Some(topic.into()), ..Default::default() };
        f.commands.start_command_process(db, input).unwrap().unwrap()
    }

    /// @covers CARDPROCESS-01
    #[test]
    fn closing_a_card_stops_its_groups_and_leaves_the_others() {
        let f = fixture("cards");
        let db = database();
        assert_eq!(card_id_for_topic(&db, Some("topic-c")).as_deref(), Some("card-c"));
        let a = start(&f, &db, "sleep 60 & sleep 60", "topic-a");
        let b = start(&f, &db, "sleep 60", "topic-b");
        for closing in f.commands.reconcile_closed_command_processes(&db) {
            assert!(closing.join().unwrap());
        }
        wait_until(|| f.commands.running_rows().iter().all(|r| r.process_id != a.process_id));
        assert!(!process_group_alive(a.pid));
        assert!(process_group_alive(b.pid));
        assert!(f.commands.row(&a.process_id).unwrap().cmd.unwrap().stopped == Some(true));
        for closing in f.commands.stop_topic_command_processes("topic-b") {
            assert!(closing.join().unwrap());
        }
        wait_until(|| f.commands.running_rows().is_empty());
        assert!(!process_group_alive(b.pid));
        assert!(f.commands.process_groups().list().is_empty());
    }

    #[test]
    fn a_group_closed_as_it_starts_ends_on_term_and_a_second_close_waits() {
        let f = fixture("early");
        let db = database();
        let started = start(&f, &db, "sleep 60", "topic-b");
        let began = Instant::now();
        let first = f.commands.stop_command(&started.process_id).unwrap();
        let second = f.commands.stop_command(&started.process_id);
        assert!(first.join().unwrap());
        if let Some(second) = second {
            assert!(second.join().unwrap());
        }
        assert!(began.elapsed() < Duration::from_secs(8));
        wait_until(|| f.commands.running_rows().is_empty());
        assert!(!process_group_alive(started.pid));
    }
}


/// @covers CMDRUN-08
#[test]
fn a_dropped_run_is_recalled_with_its_outcome_and_its_log() {
    let f = fixture("recall");
    let mut build = row("build", Some(meta("s", "t")));
    build.project_path = "/mine".into();
    build.exit_code = Some(3);
    f.commands.insert_running(build);
    f.commands.add_to_recent("build");
    for i in 0..11 {
        let id = format!("other{i}");
        f.commands.insert_running(row(&id, None));
        f.commands.add_to_recent(&id);
    }
    assert!(f.commands.row("build").is_none());
    let recalled = f.commands.recalled_row("build").expect("remembered");
    assert_eq!((recalled.project_path.as_str(), recalled.exit_code), ("/mine", Some(3)));
    assert_eq!(recalled.output, ["[log no longer on disk: only the outcome is known]"]);
}

/// Ten rows that owe a wake fill the list: the one somebody waits on ended, left the list at once, and the
/// wait went on reading it as running.
/// @covers CMDRUN-08
#[test]
fn a_run_somebody_waits_on_stays_in_the_list_when_it_ends() {
    let f = fixture("awaited");
    for i in 0..10 {
        let id = format!("owed{i}");
        f.commands.insert_running(row(&id, Some(CommandMeta { wake: true, ..meta("s", "t") })));
        f.commands.add_to_recent(&id);
    }
    for (id, awaited) in [("awaited", true), ("nobody", false)] {
        f.commands.insert_running(row(id, Some(meta("s", "t"))));
        if awaited {
            f.host.state().watched.insert(id.into());
        }
        f.commands.add_to_recent(id);
        assert_eq!(f.commands.row(id).is_some(), awaited, "{id}");
    }
}
