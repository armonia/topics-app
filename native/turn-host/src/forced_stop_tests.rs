//! Who a stop may signal, tried on processes started here.

use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};

use super::*;
use crate::chat_procs::started_of;

/// The stop of a command that leads its group, with the answers of `source`.
async fn stop(root: u32, source: Source) -> Vec<String> {
    Stop::ask(Target { root, group: true }, source, GRACE).await.force().await
}

/// A command as `isolate` starts it: in a group it leads.
fn command(script: &str) -> (Child, u32) {
    let child = Command::new("/bin/bash").args(["-c", script]).process_group(0).stdout(Stdio::null()).stderr(Stdio::null()).spawn().expect("bash");
    let pid = child.id();
    (child, pid)
}

fn alive(pid: u32) -> bool {
    started_of(pid).is_some()
}

async fn until(what: impl Fn() -> bool) -> bool {
    for _ in 0..60 {
        if what() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

/// A folder of one test, with a `ps` that does `first` when asked the first time and
/// `others` after that.
struct Bench(PathBuf);

impl Bench {
    fn new(name: &str, first: &str, others: &str) -> Bench {
        let dir = std::env::temp_dir().join(format!("forced-stop-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("folder");
        let at = dir.display();
        let text = format!("#!/bin/bash\n{TRUE_PS_BODY}\necho $$ >> {at}/asked\nif [ $(wc -l < {at}/asked) -eq 1 ]; then\n{first}\nelse\n{others}\nfi\n");
        std::fs::write(dir.join("ps"), text).expect("script");
        std::fs::set_permissions(dir.join("ps"), std::fs::Permissions::from_mode(0o755)).expect("executable");
        Bench(dir)
    }
    fn source(&self) -> Source {
        Source::Ps(self.0.join("ps"))
    }
    fn file(&self, name: &str) -> String {
        self.0.join(name).display().to_string()
    }
    async fn pid(&self, name: &str) -> u32 {
        let read = || std::fs::read_to_string(self.0.join(name)).ok()?.trim().parse::<u32>().ok();
        assert!(until(|| read().is_some()).await, "{name} was never written");
        read().expect("a pid")
    }
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

const TRUE_PS: &str = "true_ps";
/// What runs, as `ps` tells it. On Linux the start comes from the kernel: the date of `ps`
/// follows the clock there, and where the clock is corrected a test would fall by chance.
#[cfg(target_os = "linux")]
const TRUE_PS_BODY: &str = r#"true_ps() { ps -axo pid=,ppid=,pgid=,stat= | awk '{ f = "/proc/" $1 "/stat"; if ((getline line < f) > 0) { sub(/.*\) /, "", line); split(line, at, " "); print $1, $2, $3, $4, at[20] } close(f) }'; }"#;
#[cfg(not(target_os = "linux"))]
const TRUE_PS_BODY: &str = "true_ps() { ps -axo pid=,ppid=,pgid=,stat=,lstart=; }";
const STUCK_PS: &str = "exec sleep 290";

/// The answer comes late, and the pid it gives to a child of ours is a stranger's by
/// now: no signal reaches it, not even the first.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn a_pid_that_changed_hands_while_ps_answered_gets_no_signal() {
    let (mut stranger, other) = command("sleep 60; :");
    let (mut child, root) = command("sleep 60; :");
    let late = format!("real=$(true_ps); sleep 1.5; echo \"$real\" | awk '$1 == {other} {{ print {other}, {root}, {other}, \"S Sat Jan 1 00:00:00 2000\"; next }} {{ print }}'");
    let bench = Bench::new("stranger", &late, TRUE_PS);
    stop(root, bench.source()).await;
    assert!(until(|| !alive(root)).await, "the command is still there");
    let spared = alive(other) && stranger.try_wait().expect("status").is_none();
    send(-(other as i32), libc::SIGKILL);
    stranger.wait().expect("reaped");
    child.wait().expect("reaped");
    assert!(spared, "a process that was never ours got a signal");
}

/// A child born, and gone to a group of its own, while `ps` was answering.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn a_child_born_while_ps_answered_is_stopped_too() {
    let bench = Bench::new("newborn", "real=$(true_ps); sleep 2.5; echo \"$real\"", TRUE_PS);
    let (mut child, root) = command(&format!("set -m; sleep 1; sleep 60 & echo $! > {}; wait", bench.file("born")));
    stop(root, bench.source()).await;
    let born = bench.pid("born").await;
    let gone = until(|| !alive(born)).await;
    signal(born, libc::SIGKILL);
    child.wait().expect("reaped");
    assert!(gone, "{born} was left alive, and nobody said it");
}

/// `ps` never answers: the group is stopped all the same, what left it stays and is
/// said, and no `ps` stays behind to hold the host open.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn with_no_answer_the_group_is_stopped_and_the_rest_is_said() {
    let bench = Bench::new("silent", STUCK_PS, STUCK_PS);
    let (mut child, root) = command(&format!("set -m; sleep 60 & echo $! > {}; wait", bench.file("apart")));
    let apart = bench.pid("apart").await;
    let stopping = stop(root, bench.source());
    tokio::pin!(stopping);
    let over = tokio::time::timeout(READING_DEADLINE + Duration::from_secs(2), &mut stopping).await;
    assert!(over.is_err() && !alive(root), "the group was not stopped within the deadline of one reading");
    let said = stopping.await;
    let left = alive(apart);
    signal(apart, libc::SIGKILL);
    child.wait().expect("reaped");
    assert!(left, "a process nobody recognised was killed");
    assert!(said.len() == 2 && said[0].contains("what it started elsewhere was not") && said[1].contains("was not forced"), "{said:?}");
    let asked = std::fs::read_to_string(bench.0.join("asked")).expect("asked");
    let stuck: Vec<u32> = asked.lines().filter_map(|pid| pid.parse().ok()).collect();
    assert!(stuck.len() >= 2 && until(|| stuck.iter().all(|pid| !alive(*pid))).await, "a stuck ps is still there: {stuck:?}");
}

/// The first answer never comes and the second does: who left the group is stopped then.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn who_is_found_only_after_the_first_signal_is_stopped_then() {
    let bench = Bench::new("second", STUCK_PS, TRUE_PS);
    let (mut child, root) = command(&format!("trap : TERM; set -m; sleep 60 & echo $! > {}; while :; do sleep 0.2; done", bench.file("apart")));
    let apart = bench.pid("apart").await;
    let said = stop(root, bench.source()).await;
    assert!(until(|| !alive(root) && !alive(apart)).await, "{said:?}");
    child.wait().expect("reaped");
    assert_eq!(said.len(), 1, "{said:?}");
}

/// A command that does not leave by itself, and a child it starts on its way out, in a
/// group of its own. With what this system asks, and with `ps`.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn a_command_that_ignores_the_first_signal_is_forced_with_what_it_started_meanwhile() {
    for name in ["own", "ps"] {
        let bench = Bench::new(&format!("stubborn-{name}"), TRUE_PS, TRUE_PS);
        let source = if name == "own" { Source::of_this_system() } else { bench.source() };
        let (late, ready) = (bench.file("late"), bench.file("ready"));
        let (mut child, root) = command(&format!("trap 'set -m; sleep 60 & echo $! > {late}; set +m' TERM; echo 1 > {ready}; while :; do sleep 0.2; done"));
        bench.pid("ready").await;
        let said = stop(root, source).await;
        let late = bench.pid("late").await;
        assert!(until(|| !alive(root) && !alive(late)).await, "{name}: {said:?}");
        child.wait().expect("reaped");
        assert!(said.is_empty(), "{name}: {said:?}");
    }
}

/// What runs under a shell, asked while `ps` is late: the stranger that took the pid of
/// a child is not one of its own, and no answer at all is not «nothing runs there».
///
/// @covers BGSHELL-04
#[tokio::test]
async fn a_pid_that_changed_hands_is_not_under_the_shell() {
    let (mut stranger, other) = command("sleep 60; :");
    let (mut child, root) = command("sleep 60; :");
    let late = format!("real=$(true_ps); sleep 1.5; echo \"$real\" | awk '$1 == {other} {{ $2 = {root} }} {{ print }}'");
    let bench = Bench::new("under", &late, TRUE_PS);
    let found = under(&[root], &bench.source()).await.expect("a good answer");
    let nobody = Bench::new("under-silent", STUCK_PS, STUCK_PS);
    let unknown = under(&[root], &nobody.source()).await;
    for pid in [other, root] {
        send(-(pid as i32), libc::SIGKILL);
    }
    stranger.wait().expect("reaped");
    child.wait().expect("reaped");
    assert!(found[&root].len() == 1 && !found[&root].contains_key(&other), "{found:?}");
    assert!(unknown.is_none());
}

/// What a finished shell left: who is still the same goes with what it started, who took
/// a pid of its own stays. With no answer nobody gets a signal, and it is said.
///
/// @covers BGSHELL-04
#[tokio::test]
async fn only_what_the_shell_left_is_stopped() {
    let source = Source::of_this_system();
    let ((mut stranger, other), (mut orphan, ours)) = (command("sleep 60; :"), command("trap '' TERM; while :; do sleep 0.2; done"));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let now = source.fresh().await.expect("a reading");
    let known = HashMap::from([(ours, now[&ours].started.clone()), (other, "an earlier process".to_owned())]);

    let nobody = Bench::new("left-silent", STUCK_PS, STUCK_PS);
    let said = left(known.clone(), &nobody.source(), Duration::from_millis(300)).await;
    let untouched = alive(ours) && alive(other);
    let quiet = left(known, &source, Duration::from_millis(300)).await;
    let (gone, spared) = (until(|| !alive(ours)).await, alive(other));
    for pid in [other, ours] {
        send(-(pid as i32), libc::SIGKILL);
    }
    stranger.wait().expect("reaped");
    orphan.wait().expect("reaped");
    assert!(untouched && said.len() == 1 && said[0].contains(&format!("{ours} (bash)")) && said[0].contains("was not asked to stop"), "{said:?}");
    assert!(gone, "what the shell left is still there");
    assert!(spared, "a process that was never ours got a signal");
    assert!(quiet.is_empty(), "{quiet:?}");
}

/// The pid, and the group, of a command that ended are another's by now.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn a_process_that_took_the_pid_of_ours_is_left_alive_and_said() {
    let source = Source::of_this_system();
    let (mut stranger, pid) = command("sleep 60 & wait");
    let group = || async { Target { root: pid, group: true }.tree_in(&source.fresh().await.expect("a reading")) };
    let mut now = group().await;
    while now.len() < 2 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        now = group().await;
    }
    let before: Reading = now.iter().map(|(pid, seen)| (*pid, Seen { started: "an earlier process".into(), ..seen.clone() })).collect();
    for known in [before, Reading::new()] {
        let (mut said, expected) = (Vec::new(), if known.is_empty() { 1 } else { 2 });
        force(Target { root: pid, group: true }, &known, &source.fresh().await.expect("a reading"), false, &mut said);
        assert_eq!(said.len(), expected, "{said:?}");
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(now.keys().all(|pid| alive(*pid)), "a process that is not ours was killed");

    // Control: what is known for what it is does go.
    force(Target { root: pid, group: true }, &now, &source.fresh().await.expect("a reading"), false, &mut Vec::new());
    assert!(until(|| now.keys().all(|pid| !alive(*pid))).await);
    stranger.wait().expect("reaped");
}

/// The command is over and a child of its group is not: the child proves the group, and
/// what it started there meanwhile goes too.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn what_a_finished_command_left_in_its_group_is_forced() {
    let source = Source::of_this_system();
    let of = |root| Target { root, group: true };
    let (mut child, root) = command("(trap '' TERM; sleep 1; sleep 60 & while :; do sleep 0.2; done) & sleep 0.5");
    tokio::time::sleep(Duration::from_millis(250)).await;
    let mut known = of(root).tree_in(&source.fresh().await.expect("a reading"));
    known.remove(&root);
    child.wait().expect("the command is over");
    tokio::time::sleep(Duration::from_millis(1_400)).await;
    let left = of(root).tree_in(&source.fresh().await.expect("a reading"));
    assert!(left.len() > 1 && !left.contains_key(&root), "{left:?}");
    force(of(root), &known, &source.fresh().await.expect("a reading"), false, &mut Vec::new());
    assert!(until(|| left.keys().all(|pid| !alive(*pid))).await, "{left:?}");
}

/// A process that leads no group, named by who asks: it and its children go. When nobody
/// answers it goes alone, if it obeys the first signal. Its neighbours stay.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn a_process_with_no_group_of_its_own_is_stopped_by_its_name() {
    for (name, others) in [("true", TRUE_PS), ("stuck", STUCK_PS)] {
        let bench = Bench::new(&format!("alone-{name}"), others, others);
        // The command and its neighbour share the group of the shell that started them.
        let script = format!(
            "bash -c 'sleep 60 & echo $! > {}; exec sleep 60' & echo $! > {}; sleep 60 & echo $! > {}; wait",
            bench.file("child"),
            bench.file("named"),
            bench.file("neighbour")
        );
        let (mut shell, leader) = command(&script);
        let (named, child, neighbour) = (bench.pid("named").await, bench.pid("child").await, bench.pid("neighbour").await);
        let said = Stop::ask(Target { root: named, group: false }, bench.source(), Duration::from_millis(500)).await.force().await;
        let (gone, kept) = (until(|| !alive(named)).await, alive(neighbour) && alive(leader));
        let child_left = alive(child);
        send(-(leader as i32), libc::SIGKILL);
        shell.wait().expect("reaped");
        assert!(gone && kept, "{name}: {said:?}");
        assert_eq!((child_left, said.is_empty()), (name == "stuck", name == "true"), "{name}: {said:?}");
    }
}

/// Nobody answered when a process with no group was named, and it ignores the first signal.
/// Its number was never free since: it is still the one that was named, and is forced.
/// Once nobody can say so it is left alone, and that is said.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn a_name_is_proof_only_while_its_number_was_never_free() {
    let bench = Bench::new("name", STUCK_PS, TRUE_PS);
    let (mut shell, leader) = command(&format!("bash -c \"trap : TERM; for i in {{1..300}}; do sleep 0.2; done\" & echo $! > {}; wait", bench.file("named")));
    let named = bench.pid("named").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (target, mut doubt) = (Target { root: named, group: false }, Vec::new());
    force(target, &Reading::new(), &Source::of_this_system().fresh().await.expect("a reading"), false, &mut doubt);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let left = alive(named);
    let said = Stop::ask(target, bench.source(), Duration::from_millis(500)).await.force().await;
    let gone = until(|| !alive(named)).await;
    send(-(leader as i32), libc::SIGKILL);
    shell.wait().expect("reaped");
    assert!(left && doubt.len() == 1 && doubt[0].contains("nobody can say"), "{doubt:?}");
    assert!(gone, "{said:?}");
}

const FOURTH_TIME: &str = "[ $(wc -l < \"$(dirname \"$0\")/asked\") -ge 4 ] || exit 1\ntrue_ps";

/// Three questions with no answer and a fourth with one: a command that ignores the first
/// signal is stopped all the same, with what it has in a group of its own.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn a_reading_that_fails_three_times_is_asked_a_fourth() {
    let bench = Bench::new("fourth", "exit 1", FOURTH_TIME);
    let (mut child, root) = command(&format!("trap '' TERM; set -m; sleep 60 & echo $! > {}; while :; do sleep 0.2; done", bench.file("apart")));
    let apart = bench.pid("apart").await;
    let said = Stop::ask(Target { root, group: true }, bench.source(), Duration::from_millis(200)).await.force().await;
    let gone = until(|| !alive(root) && !alive(apart)).await;
    send(-(root as i32), libc::SIGKILL);
    signal(apart, libc::SIGKILL);
    child.wait().expect("reaped");
    assert!(gone, "{said:?}");

    // The same for what a finished shell left.
    let bench = Bench::new("fourth-left", "exit 1", FOURTH_TIME);
    let (mut orphan, ours) = command("trap '' TERM; while :; do sleep 0.2; done");
    let known = HashMap::from([(ours, started_by_ps(ours, &bench).await)]);
    let said = left(known, &bench.source(), Duration::from_millis(200)).await;
    let gone = until(|| !alive(ours)).await;
    send(-(ours as i32), libc::SIGKILL);
    orphan.wait().expect("reaped");
    assert!(gone && said.is_empty(), "{said:?}");
}

/// The mark as the `ps` of the bench tells it, without spending one of its answers.
async fn started_by_ps(pid: u32, bench: &Bench) -> String {
    let other = Bench::new("mark", TRUE_PS, TRUE_PS);
    let mark = other.source().fresh().await.expect("a reading")[&pid].started.clone();
    assert!(!bench.0.join("asked").exists());
    mark
}

/// Nobody ever answers: what is left is in the log, with its pid and its command.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn when_nobody_ever_answers_the_log_names_what_is_left() {
    let bench = Bench::new("never", "exit 1", "exit 1");
    let (mut child, root) = command("trap '' TERM; while :; do sleep 0.2; done");
    tokio::time::sleep(Duration::from_millis(300)).await;
    let said = Stop::ask(Target { root, group: true }, bench.source(), Duration::from_millis(200)).await.force().await;
    let left = alive(root);
    send(-(root as i32), libc::SIGKILL);
    child.wait().expect("reaped");
    assert!(left, "forced with no proof");
    assert!(said.last().is_some_and(|line| line.contains(&format!("{root} (bash)")) && line.contains("was not forced")), "{said:?}");
    let asked = std::fs::read_to_string(bench.0.join("asked")).expect("asked").lines().count();
    assert!(asked >= 4, "asked {asked} times");
}

/// A command that leaves at the first signal, and starts a child in its own group as it
/// goes: nobody the first reading knew is left, and the number of the group was never free.
///
/// @covers PROC-CLOCK-01
#[tokio::test]
async fn a_child_started_on_the_way_out_goes_with_its_group() {
    for name in ["own", "ps"] {
        let bench = Bench::new(&format!("way-out-{name}"), TRUE_PS, TRUE_PS);
        let source = if name == "own" { Source::of_this_system() } else { bench.source() };
        let (late, ready) = (bench.file("late"), bench.file("ready"));
        let (mut child, root) = command(&format!("trap 'sleep 60 & echo $! > {late}; exit' TERM; echo 1 > {ready}; while :; do sleep 0.2; done"));
        bench.pid("ready").await;
        let asked = Stop::ask(Target { root, group: true }, source, Duration::from_millis(1_500)).await;
        child.wait().expect("reaped");
        let late = bench.pid("late").await;
        let before = alive(late);
        let said = asked.force().await;
        let gone = until(|| !alive(late)).await;
        signal(late, libc::SIGKILL);
        assert!(before && gone && said.is_empty(), "{name}: {said:?}");
    }
}
