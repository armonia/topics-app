//! What an agent launched is counted apart from Topics. @covers RUSTSRV-10

use std::process::{Command, Stdio};

use topics_server_providers::core::procs::{clear_session_cli_pid, set_session_cli_pid};

use super::*;
use crate::wire::nodes::test_app;

#[test]
fn the_child_of_an_agent_cli_is_counted_as_its_command() {
    let server = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let _entered = server.enter();
    let app = test_app("scripts-axis");
    // A shell stands for the CLI of a chat, `sleep` for the command it runs.
    let mut cli = Command::new("sh").args(["-c", "sleep 30 & echo $!; wait"]).stdout(Stdio::piped()).spawn().unwrap();
    let mut line = String::new();
    std::io::BufRead::read_line(&mut std::io::BufReader::new(cli.stdout.take().unwrap()), &mut line).unwrap();
    let command: i64 = line.trim().parse().unwrap();
    set_session_cli_pid("scripts-axis-chat", Some(cli.id()));

    let fleet = app.services.get::<Fleet>();
    let usage = fleet.usage_within(0.0);
    // The same table with the CLI as the only root, so no other test's process is in it.
    let table = fleet.last_table().expect("the process table of the reading");
    let roots = [("server".to_string(), i64::from(cli.id()))];
    let scripts = script_roots(&app);
    let split = FleetMachine.summarize(FleetSummaryInput {
        rows: &table.rows,
        roots: roots.to_vec(),
        instant_cpu: None,
        cores: 1.0,
        sessions: Vec::new(),
        scripts,
        responsible_pid: None,
        cwd_of: &|_| None,
        project_paths: Vec::new(),
    });

    clear_session_cli_pid("scripts-axis-chat");
    // SAFETY: the pid of a `sleep` this test started and that is still its own.
    unsafe { libc::kill(command as i32, libc::SIGKILL) };
    let _ = cli.wait();

    assert!(usage["scriptsProcessCount"].as_i64() >= Some(1), "the fleet does not know what agents launched: {usage}");
    assert_eq!(split["scriptsProcessCount"], 1, "the command is not counted apart: {split}");
    assert_eq!(split["processCount"], 1, "the command is still in Topics' own number: {split}");
}
