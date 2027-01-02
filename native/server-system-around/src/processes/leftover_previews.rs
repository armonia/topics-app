//! `server/lib/chat-leftover-previews.ts`: what a stopped chat left listening,
//! and nobody uses, is closed. A process goes only when all of this holds for
//! twelve hours: a chat left it detached, it listens on a TCP port, nobody is
//! connected to it, its tree used no CPU, the chat has been still that long,
//! and it is not a declared service. The chat gets one line with the command
//! that brings it back.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::tcp_watch::{has_visitor, TcpTable};

pub const LEFTOVER_IDLE_MS: i64 = 12 * 60 * 60_000;

/// Above this share of one core, between two looks, a tree is working.
const BUSY_CORE_SHARE: f64 = 0.01;

#[derive(Debug, Clone, Default)]
pub struct LeftoverRow {
    pub pid: i64,
    pub ppid: i64,
    pub cpu_seconds: f64,
    pub command: String,
}

/// When a candidate was first seen unused, and what it had spent at the last
/// look. Persisted: the server restarts often.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Watched {
    pub since: i64,
    pub at: i64,
    pub cpu_seconds: f64,
}

pub type LeftoverState = BTreeMap<String, Watched>;

pub trait LeftoverWorld {
    fn now(&self) -> i64;
    /// The chat exists, has no turn open and nothing was said in it for [`LEFTOVER_IDLE_MS`].
    fn chat_still(&self, session_key: &str) -> bool;
    fn cwd_of(&self, pid: i64) -> Option<String>;
    fn kill(&mut self, pid: i64) -> Result<(), String>;
    /// One line in the chat.
    fn say(&mut self, session_key: &str, text: &str);
    fn log(&mut self, message: &str);
}

/// A single-quoted shell word.
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn reopen_line(ports: &[u16], cwd: Option<&str>, command: &str) -> String {
    let run = cwd.map_or_else(|| command.to_string(), |cwd| format!("cd {} && {command}", quote(cwd)));
    let ports = ports.iter().map(u16::to_string).collect::<Vec<_>>().join(", ");
    format!("Anteprima chiusa: la porta {ports} era aperta da oltre 12 ore senza nessuno collegato. Per riaprirla: `{run}`") // allow-italian: chat line, as in Bun
}

/// One look. `protected` are the pids of declared services and of everything
/// Topics manages itself, `self_pid` the server's: its probes are no visit.
pub fn sweep(
    world: &mut dyn LeftoverWorld,
    detached: &BTreeMap<String, Vec<i64>>,
    rows: &[LeftoverRow],
    table: &TcpTable,
    protected: &HashSet<i64>,
    self_pid: i64,
    previous: &LeftoverState,
) -> (LeftoverState, Vec<i64>) {
    let by_pid: HashMap<i64, &LeftoverRow> = rows.iter().map(|r| (r.pid, r)).collect();
    let (mut next, mut closed) = (LeftoverState::new(), Vec::new());
    let now = world.now();
    for (session_key, pids) in detached {
        let mine: BTreeSet<i64> = pids.iter().copied().filter(|p| by_pid.contains_key(p)).collect();
        // The tops of what the chat left: closing one closes what it started.
        for &top in mine.iter().filter(|p| !mine.contains(&by_pid[p].ppid)) {
            let mut tree = BTreeSet::from([top]);
            loop {
                let more: Vec<i64> = mine.iter().copied().filter(|p| !tree.contains(p) && tree.contains(&by_pid[p].ppid)).collect();
                if more.is_empty() {
                    break;
                }
                tree.extend(more);
            }
            let ports: Vec<u16> = table.listeners.iter().filter(|l| tree.contains(&l.0)).map(|l| l.1).collect::<BTreeSet<_>>().into_iter().collect();
            if ports.is_empty() {
                continue;
            }
            let row = by_pid[&top];
            let key = format!("{top} {}", row.command);
            let cpu_seconds: f64 = tree.iter().map(|p| by_pid[p].cpu_seconds).sum();
            let before = previous.get(&key);
            let busy = before.is_some_and(|b| cpu_seconds - b.cpu_seconds > ((now - b.at) as f64 / 1000.0) * BUSY_CORE_SHARE);
            let used = busy || ports.iter().any(|p| has_visitor(table, *p, self_pid)) || tree.iter().any(|p| protected.contains(p));
            let since = before.filter(|_| !used).map_or(now, |b| b.since);
            if used || now - since < LEFTOVER_IDLE_MS || !world.chat_still(session_key) {
                next.insert(key, Watched { since, at: now, cpu_seconds });
                continue;
            }
            let cwd = world.cwd_of(top);
            if let Err(error) = world.kill(top) {
                world.log(&format!("could not close pid {top}: {error}"));
                next.insert(key, Watched { since, at: now, cpu_seconds });
                continue;
            }
            closed.push(top);
            let listed = ports.iter().map(u16::to_string).collect::<Vec<_>>().join(",");
            world.log(&format!("{session_key}: closed pid {top} on :{listed}, unused for 12 h"));
            world.say(session_key, &reopen_line(&ports, cwd.as_deref(), &row.command));
        }
    }
    (next, closed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct World {
        now: i64,
        busy_chat: bool,
        killed: Vec<i64>,
        said: Vec<String>,
    }

    impl LeftoverWorld for World {
        fn now(&self) -> i64 {
            self.now
        }
        fn chat_still(&self, _: &str) -> bool {
            !self.busy_chat
        }
        fn cwd_of(&self, _: i64) -> Option<String> {
            Some("/w/app".into())
        }
        fn kill(&mut self, pid: i64) -> Result<(), String> {
            self.killed.push(pid);
            Ok(())
        }
        fn say(&mut self, _: &str, text: &str) {
            self.said.push(text.into());
        }
        fn log(&mut self, _: &str) {}
    }

    /// @covers TURN-CEILING-03
    #[test]
    fn a_listener_left_by_a_still_chat_is_closed_after_twelve_unused_hours() {
        let detached = BTreeMap::from([("topic:a".to_string(), vec![20, 21])]);
        let rows = [
            LeftoverRow { pid: 20, ppid: 1, cpu_seconds: 1.0, command: "node server.mjs".into() },
            LeftoverRow { pid: 21, ppid: 20, cpu_seconds: 1.0, command: "esbuild".into() },
        ];
        let quiet = TcpTable { listeners: vec![(21, 4321)], established: Vec::new() };
        let visited = TcpTable { listeners: vec![(21, 4321)], established: vec![(77, 4321, 5000)] };
        let look = |world: &mut World, table: &TcpTable, protected: &[i64], previous: &LeftoverState| {
            sweep(world, &detached, &rows, table, &protected.iter().copied().collect(), 1, previous)
        };
        let mut world = World::default();
        let (first, _) = look(&mut world, &quiet, &[], &LeftoverState::new());
        world.now = LEFTOVER_IDLE_MS;
        // A visitor, a protected pid or a chat still being written in all spare it.
        assert!(look(&mut world, &visited, &[], &first).1.is_empty());
        assert!(look(&mut world, &quiet, &[20], &first).1.is_empty());
        world.busy_chat = true;
        assert!(look(&mut world, &quiet, &[], &first).1.is_empty());
        world.busy_chat = false;
        let (next, closed) = look(&mut world, &quiet, &[], &first);
        assert_eq!((closed, world.killed.clone(), next.len()), (vec![20], vec![20], 0));
        assert!(world.said[0].contains("4321") && world.said[0].contains("cd '/w/app' && node server.mjs"), "{}", world.said[0]);
    }
}
