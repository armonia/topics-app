//! `services/swap-freeze.ts`: with the machine in sustained swap, the heaviest
//! command an agent launched in the background is stopped until there is room.
//! It never stops the server, an agent CLI, its MCP servers, a foreground
//! command or a tree somebody outside is connected to.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use topics_server_core::js::iso_time;

use super::agent_tool_children::{
    allowed_groups, contains_agent_cli, descendant_pids, guard_set, parse_lstart, record_claims_process, tool_roots, Group, GuardRoles,
    Pids, PsRow, ToolRoot, ToolRootKind,
};
use super::jsish;
use super::ports::{FreezerWorld, HeldMemory, LedgerBatch, LedgerGroupRef, LedgerPidRef, LedgerTreeHead, SwapVerdict};
use super::probes::looks_like_app_executable;

pub const FREEZE_MIN_GB: f64 = 0.5;
pub const FREEZE_MIN_CORES: f64 = 0.1;
pub const FREEZE_MAX_MS: i64 = 600_000;
pub const FREEZES_PER_TREE: i64 = 2;
pub const NO_EFFECT_RATIO: f64 = 0.8;
pub const NO_EFFECT_FROM_MS: i64 = 120_000;
pub const NO_EFFECT_TO_MS: i64 = 180_000;
pub const SWAP_ACTION_SPACING_MS: i64 = 120_000;
pub const SWAP_EPISODE_CALM_MS: i64 = 5 * 60_000;
pub const LOG_COMMAND_MAX: usize = 120;
/// Two ten-second beats and a margin: older than this is not the previous beat.
const CPU_BASE_MAX_AGE_MS: i64 = 25_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreezeCandidate {
    pub root: ToolRoot,
    pub tree_pids: Vec<i64>,
    pub xpc_pids: Vec<i64>,
    #[serde(rename = "footprintGB")]
    pub footprint_gb: f64,
    #[serde(rename = "residentGB")]
    pub resident_gb: f64,
    pub cpu_cores: f64,
    pub frozen_count: i64,
    pub started_at: i64,
}

/// The newest heavy tree; `Err` is why none (`belowFloor`, `onlyTurn`, `exhausted`).
pub fn pick_victim<'a>(candidates: &[&'a FreezeCandidate], in_flight: Option<usize>) -> Result<&'a FreezeCandidate, &'static str> {
    let heavy: Vec<&FreezeCandidate> =
        candidates.iter().copied().filter(|c| c.footprint_gb >= FREEZE_MIN_GB && c.cpu_cores >= FREEZE_MIN_CORES).collect();
    if heavy.is_empty() {
        return Err("belowFloor");
    }
    if in_flight.is_some_and(|n| n.max(candidates.len()) <= 1) {
        return Err("onlyTurn");
    }
    let starts_later = |a: &FreezeCandidate, b: &FreezeCandidate| {
        if b.started_at != a.started_at {
            b.started_at > a.started_at
        } else if b.footprint_gb != a.footprint_gb {
            b.footprint_gb > a.footprint_gb
        } else {
            b.cpu_cores > a.cpu_cores
        }
    };
    heavy
        .into_iter()
        .filter(|c| c.frozen_count < FREEZES_PER_TREE)
        .reduce(|a, b| if starts_later(a, b) { b } else { a })
        .ok_or("exhausted")
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThawInput {
    pub now: i64,
    pub frozen_at: i64,
    pub owner_gone: bool,
    pub sustained: bool,
    pub calm_for_ms: i64,
    #[serde(rename = "heldGB")]
    pub held_gb: Option<f64>,
    #[serde(rename = "heldGBAtFreeze")]
    pub held_gb_at_freeze: Option<f64>,
    #[serde(rename = "residentGBAtFreeze")]
    pub resident_gb_at_freeze: f64,
    pub pages_read_back_per_s: Option<f64>,
    pub pages_read_back_at_freeze: Option<f64>,
    pub effect_already_read: bool,
}

/// What a frozen tree is asked on every beat. The first answer that holds wins.
pub fn thaw_reason(i: &ThawInput) -> Option<&'static str> {
    if i.owner_gone {
        return Some("owner gone");
    }
    let age = i.now - i.frozen_at;
    if !i.sustained {
        if i.calm_for_ms >= SWAP_EPISODE_CALM_MS {
            return Some("room");
        }
        let back = i.resident_gb_at_freeze.max(FREEZE_MIN_GB);
        if matches!((i.held_gb, i.held_gb_at_freeze), (Some(held), Some(then)) if held - then >= back) {
            return Some("room");
        }
    }
    if !i.effect_already_read && (NO_EFFECT_FROM_MS..NO_EFFECT_TO_MS).contains(&age) {
        if let (Some(now), Some(then)) = (i.pages_read_back_per_s, i.pages_read_back_at_freeze) {
            if then > 0.0 && now >= NO_EFFECT_RATIO * then {
                return Some("no effect");
            }
        }
    }
    (age >= FREEZE_MAX_MS).then_some("max")
}

/// A command as a log line shows it: one line, cut with an ellipsis.
pub fn one_line(command: &str, max: usize) -> String {
    let flat = jsish::trim(&jsish::collapse_spaces(command)).to_string();
    if jsish::len16(&flat) <= max {
        return flat;
    }
    format!("{}…", jsish::head16_whole(&flat, max - 1))
}

fn line(command: &str) -> String {
    one_line(command, LOG_COMMAND_MAX)
}

fn gb(n: Option<f64>) -> String {
    n.filter(|n| n.is_finite()).map_or_else(|| "?".into(), |n| jsish::to_fixed(n, 1))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwapFreezeView {
    pub id: String,
    pub session_key: String,
    pub topic_id: Option<String>,
    pub terminal_id: Option<String>,
    pub task_id: Option<String>,
    pub command: String,
    #[serde(rename = "footprintGB")]
    pub footprint_gb: f64,
    pub pages_read_back_per_s: Option<f64>,
    #[serde(rename = "debtGBPerMin")]
    pub debt_gb_per_min: Option<f64>,
    pub frozen_at: i64,
    pub thaw_by: i64,
    pub n: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum FreezeEvent {
    Frozen {
        view: SwapFreezeView,
    },
    Thawed {
        view: SwapFreezeView,
        reason: String,
        #[serde(rename = "frozenMs")]
        frozen_ms: i64,
    },
}

/// A command the CPU governor may pause. `started_at` is 0 when unreadable.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreezableCommand {
    pub root: ToolRoot,
    pub started_at: i64,
}

/// What the check brake did on the same beat.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Brake {
    pub interrupted: bool,
    pub skipped: Option<String>,
}

struct FrozenTree {
    tree_id: String,
    root: ToolRoot,
    batches: Vec<LedgerBatch>,
    frozen_at: i64,
    n: i64,
    footprint_gb: f64,
    resident_gb_at_freeze: f64,
    held_gb_at_freeze: Option<f64>,
    pages_at_freeze: Option<f64>,
    debt_at_freeze: Option<f64>,
    effect_already_read: bool,
}

impl FrozenTree {
    fn view(&self) -> SwapFreezeView {
        let command = &self.root.command;
        SwapFreezeView {
            id: self.tree_id.clone(),
            session_key: self.root.session_key.clone(),
            topic_id: self.root.topic_id.clone(),
            terminal_id: self.root.terminal_id.clone(),
            task_id: self.root.task_id.clone(),
            command: if jsish::len16(command) > 80 { format!("{}…", jsish::head16(command, 79)) } else { command.clone() },
            footprint_gb: self.footprint_gb,
            pages_read_back_per_s: self.pages_at_freeze,
            debt_gb_per_min: self.debt_at_freeze,
            frozen_at: self.frozen_at,
            thaw_by: self.frozen_at + FREEZE_MAX_MS,
            n: self.n,
        }
    }
}

/// The freezer. One beat at a time: `tick` takes `&mut self`.
pub struct SwapFreezer {
    frozen: Vec<FrozenTree>,
    history: HashMap<String, Vec<(i64, i64)>>,
    cpu_base: HashMap<i64, (i64, f64)>,
    last_freeze_at: Option<i64>,
    no_effect_this_episode: HashSet<i64>,
    thawed_this_beat: bool,
    disabled: bool,
    said_exhausted: bool,
    said_nothing: bool,
    said_only_turn: bool,
    named: HashMap<i64, HashMap<&'static str, String>>,
    calm_since: Option<i64>,
}

fn guard_roles_for(world: &dyn FreezerWorld, rows: &[PsRow]) -> GuardRoles {
    GuardRoles { native_root_pids: world.natives().iter().map(|n| n.pid).collect(), ..world.guard_roles(rows) }
}

/// No agent CLI, nothing guarded and nobody from outside connected.
fn passes_screen(world: &mut dyn FreezerWorld, table: &[PsRow], guard: &Pids, tree: &[i64]) -> bool {
    contains_agent_cli(table, tree).is_none()
        && !tree.iter().any(|p| guard.contains(p))
        && !allowed_groups(table, tree, guard).iter().any(|g| g.members.iter().any(|p| guard.contains(p)))
        && world.outside_peers(tree).is_some_and(|p| p.is_empty())
}

impl Default for SwapFreezer {
    fn default() -> Self {
        Self::new()
    }
}

impl SwapFreezer {
    pub fn new() -> Self {
        SwapFreezer {
            frozen: Vec::new(),
            history: HashMap::new(),
            cpu_base: HashMap::new(),
            last_freeze_at: None,
            no_effect_this_episode: HashSet::new(),
            thawed_this_beat: false,
            disabled: false,
            said_exhausted: false,
            said_nothing: false,
            said_only_turn: false,
            named: HashMap::new(),
            calm_since: None,
        }
    }

    /// A line about a pid is said once per kind, again only when its fact moves.
    fn log_once(&mut self, world: &mut dyn FreezerWorld, pid: i64, kind: &'static str, text: String, fact: &str) {
        let kinds = self.named.entry(pid).or_default();
        if kinds.get(kind).is_some_and(|known| known == fact) {
            return;
        }
        kinds.insert(kind, fact.to_string());
        world.log(text);
    }

    fn thaw(&mut self, world: &mut dyn FreezerWorld, index: usize, reason: &str) {
        let tree = self.frozen.remove(index);
        let mut recorded: Vec<(i64, String)> = Vec::new();
        for batch in &tree.batches {
            let pids = batch.pids.iter().map(|p| (p.pid, p.lstart.clone()));
            for (pid, lstart) in pids.chain(batch.groups.iter().map(|g| (g.pgid, g.leader_lstart.clone()))) {
                match recorded.iter_mut().find(|(p, _)| *p == pid) {
                    Some(entry) => entry.1 = lstart,
                    None => recorded.push((pid, lstart)),
                }
            }
        }
        // Only an answer from `ps` can say a pid was recycled: with none, every
        // recorded pid is continued.
        let ids: Vec<i64> = recorded.iter().map(|(p, _)| *p).collect();
        let live = world.lstart_of(&ids);
        let matches = |pid: i64, lstart: &str| live.as_ref().is_none_or(|l| l.get(&pid).is_some_and(|v| v == lstart));
        let mut recycled = 0;
        for batch in tree.batches.iter().rev() {
            for p in batch.pids.iter().rev() {
                if matches(p.pid, &p.lstart) {
                    world.signal(p.pid, false);
                } else {
                    recycled += 1;
                }
            }
            for g in &batch.groups {
                if matches(g.pgid, &g.leader_lstart) {
                    world.signal(-g.pgid, false);
                } else {
                    recycled += 1;
                }
            }
        }
        let command = line(&tree.root.command);
        if recycled > 0 {
            world.log(format!("[freeze] thaw of \"{command}\": {recycled} recorded pid(s) now hold another process, not continued"));
        }
        if live.is_none() {
            world.log(format!("[freeze] thaw of \"{command}\": ps did not answer, every recorded pid continued unchecked"));
        }
        world.release(&tree.tree_id);
        let now = world.now();
        let frozen_ms = now - tree.frozen_at;
        let spans = self.history.entry(tree.root.session_key.clone()).or_default();
        spans.push((tree.frozen_at, now));
        spans.retain(|(_, to)| now - to < 2 * 60 * 60_000);
        if spans.len() > 40 {
            spans.drain(..spans.len() - 40);
        }
        world.on_thaw_tree(&tree.root, frozen_ms);
        world.log(format!("[freeze] thawed \"{command}\" after {} s: {reason}", jsish::round(frozen_ms as f64 / 1000.0)));
        world.announce(FreezeEvent::Thawed { view: tree.view(), reason: reason.into(), frozen_ms });
    }

    fn thaw_pass(&mut self, world: &mut dyn FreezerWorld, swap: &SwapVerdict, held: &HeldMemory) {
        if self.frozen.is_empty() {
            return;
        }
        let now = world.now();
        let owners: HashSet<String> = world
            .sessions()
            .into_iter()
            .map(|s| s.session_key)
            .chain(world.natives().into_iter().map(|n| n.session_key))
            .collect();
        let ids: Vec<String> = self.frozen.iter().map(|t| t.tree_id.clone()).collect();
        for id in ids {
            let Some(index) = self.frozen.iter().position(|t| t.tree_id == id) else { continue };
            let tree = &self.frozen[index];
            let age = now - tree.frozen_at;
            let reason = thaw_reason(&ThawInput {
                now,
                frozen_at: tree.frozen_at,
                owner_gone: !owners.contains(&tree.root.session_key),
                sustained: swap.sustained,
                calm_for_ms: match self.calm_since {
                    Some(since) if !swap.sustained => now - since,
                    _ => 0,
                },
                held_gb: held.held_gb,
                held_gb_at_freeze: tree.held_gb_at_freeze,
                resident_gb_at_freeze: tree.resident_gb_at_freeze,
                pages_read_back_per_s: swap.pages_read_back_per_s,
                pages_read_back_at_freeze: tree.pages_at_freeze,
                effect_already_read: tree.effect_already_read,
            });
            let pid = tree.root.pid;
            if age >= NO_EFFECT_FROM_MS && !tree.effect_already_read {
                let text = format!(
                    "[freeze] effect of \"{}\" after {} s: swapin/s {} -> {}, debt/min {} -> {}",
                    line(&tree.root.command),
                    jsish::round(age as f64 / 1000.0),
                    gb(tree.pages_at_freeze),
                    gb(swap.pages_read_back_per_s),
                    world.signed(tree.debt_at_freeze),
                    world.signed(swap.debt_gb_per_min),
                );
                self.frozen[index].effect_already_read = true;
                world.log(text);
            }
            if let Some(reason) = reason {
                // Ten minutes bought nothing more than a freeze with no effect.
                if reason == "no effect" || reason == "max" {
                    self.no_effect_this_episode.insert(pid);
                }
                self.thawed_this_beat = true;
                self.thaw(world, index, reason);
            }
        }
    }

    /// The candidates of this beat, measured, and the foreground commands seen.
    fn measure(&mut self, world: &mut dyn FreezerWorld, table: &[PsRow], guard: &Pids) -> (Vec<FreezeCandidate>, Vec<(i64, String)>) {
        let found = tool_roots(table, &world.sessions(), &world.natives());
        for u in &found.unrecognised {
            let text = format!("[freeze] unrecognised child {} of {}: \"{}\", never signalled", u.pid, u.session_key, line(&u.command));
            self.log_once(world, u.pid, "unrecognised", text, "");
        }
        let foreground: Vec<(i64, String)> = found.foreground.into_iter().map(|f| (f.pid, f.command)).collect();
        let frozen: HashSet<i64> = self.frozen.iter().map(|t| t.root.pid).collect();
        let pids: Vec<i64> = found.roots.iter().map(|r| r.pid).collect();
        // No identity, no candidate: the freeze count is kept per identity.
        let Some(starts) = world.lstart_of(&pids) else {
            world.log("[freeze] ps did not answer with the start times of the roots: nothing is a candidate on this beat".into());
            return (Vec::new(), foreground);
        };
        let now = world.now();
        let by_pid: HashMap<i64, &PsRow> = table.iter().map(|r| (r.pid, r)).collect();
        let mut candidates = Vec::new();
        for root in found.roots {
            if frozen.contains(&root.pid) || self.no_effect_this_episode.contains(&root.pid) {
                continue;
            }
            let command = line(&root.command);
            if root.kind == ToolRootKind::ClaudeBackground && !record_claims_process(root.recorded_at, starts.get(&root.pid).map(String::as_str)) {
                let text = format!("[freeze] skipped \"{command}\": started after its background record, a later command with the same text, never frozen");
                self.log_once(world, root.pid, "staleRecord", text, "");
                continue;
            }
            let tree = descendant_pids(table, root.pid);
            if let Some(cli) = contains_agent_cli(table, &tree) {
                let text = format!("[freeze] skipped \"{command}\": its tree contains an agent CLI ({cli}), never frozen");
                self.log_once(world, root.pid, "agentCli", text, &cli.to_string());
                continue;
            }
            if tree.iter().any(|p| guard.contains(p)) {
                let text = format!("[freeze] skipped \"{command}\": its tree reaches a guarded process, never frozen");
                self.log_once(world, root.pid, "guarded", text, "");
                continue;
            }
            let mut xpc = Vec::new();
            for pid in &tree {
                let Some(row) = by_pid.get(pid).filter(|r| looks_like_app_executable(&r.command)) else { continue };
                for service in world.xpc_service_pids(*pid, &row.command, table) {
                    if !tree.contains(&service) && !guard.contains(&service) {
                        xpc.push(service);
                    }
                }
            }
            let (mut footprint, mut resident, mut cpu) = (0.0, 0.0, 0.0);
            for pid in tree.iter().chain(&xpc) {
                footprint += world.footprint_kb(*pid).unwrap_or(0.0);
                resident += world.resident_kb(*pid).unwrap_or(0.0);
                cpu += by_pid.get(pid).map_or(0.0, |r| r.cpu_seconds);
            }
            let base = self.cpu_base.insert(root.pid, (now, cpu)).filter(|(at, _)| now - at <= CPU_BASE_MAX_AGE_MS);
            // The first sustained beat of a tree has no base: it decides later.
            let cores = match base {
                Some((at, seconds)) if now > at => ((cpu - seconds) / ((now - at) as f64 / 1000.0)).max(0.0),
                _ => 0.0,
            };
            let Some(lstart) = starts.get(&root.pid).filter(|l| !l.is_empty()) else { continue };
            candidates.push(FreezeCandidate {
                started_at: parse_lstart(lstart).unwrap_or(0),
                frozen_count: world.freeze_count(&LedgerPidRef { pid: root.pid, lstart: lstart.clone() }),
                footprint_gb: (footprint * 1024.0) / 1e9,
                resident_gb: (resident * 1024.0) / 1e9,
                cpu_cores: cores,
                tree_pids: tree,
                xpc_pids: xpc,
                root,
            });
        }
        (candidates, foreground)
    }

    /// The background and native commands safe to pause for the CPU budget.
    /// Empty on any doubt.
    pub fn freezable_commands(&mut self, world: &mut dyn FreezerWorld) -> Vec<FreezableCommand> {
        let Some(table) = world.process_table().filter(|_| !self.disabled) else { return Vec::new() };
        let guard = guard_set(&table, &guard_roles_for(world, &table));
        let roots = tool_roots(&table, &world.sessions(), &world.natives()).roots;
        let pids: Vec<i64> = roots.iter().map(|r| r.pid).collect();
        let Some(starts) = world.lstart_of(&pids) else { return Vec::new() };
        let frozen: HashSet<i64> = self.frozen.iter().map(|t| t.root.pid).collect();
        let mut out = Vec::new();
        for root in roots {
            let Some(lstart) = starts.get(&root.pid).filter(|l| !l.is_empty() && !frozen.contains(&root.pid)) else { continue };
            if root.kind == ToolRootKind::ClaudeBackground && !record_claims_process(root.recorded_at, Some(lstart)) {
                continue;
            }
            let tree = descendant_pids(&table, root.pid);
            if !passes_screen(world, &table, &guard, &tree) {
                continue;
            }
            out.push(FreezableCommand { started_at: parse_lstart(lstart).unwrap_or(0), root });
        }
        out
    }

    /// The same screen for a tree that is not one of the commands (a detached
    /// job). False when in doubt.
    pub fn stoppable(&mut self, world: &mut dyn FreezerWorld, pid: i64) -> bool {
        let Some(table) = world.process_table().filter(|_| !self.disabled) else { return false };
        let guard = guard_set(&table, &guard_roles_for(world, &table));
        let tree = descendant_pids(&table, pid);
        passes_screen(world, &table, &guard, &tree)
    }

    fn freeze(&mut self, world: &mut dyn FreezerWorld, candidate: &FreezeCandidate, swap: &SwapVerdict, held: &HeldMemory) -> bool {
        let command = line(&candidate.root.command);
        let root_pid = candidate.root.pid;
        // A fresh table for the signal itself: a child forked since the walk
        // would keep working while its parent is stopped.
        let Some(table) = world.process_table() else {
            world.log(format!("[freeze] refused \"{command}\": ps did not answer with a process table"));
            return false;
        };
        let guard = guard_set(&table, &guard_roles_for(world, &table));
        let tree = descendant_pids(&table, root_pid);
        let groups = allowed_groups(&table, &tree, &guard);
        let mut all = Pids::default();
        all.extend(tree.iter().copied());
        all.extend(groups.iter().flat_map(|g| g.members.iter().copied()));
        all.extend(candidate.xpc_pids.iter().copied());
        if let Some(offender) = all.as_slice().iter().find(|p| guard.contains(p)) {
            world.log(format!("[freeze] refused: pid {offender} is guarded (server, CLI, MCP or sidecar) and is in the set of \"{command}\"; freezer off"));
            self.disabled = true;
            return false;
        }
        // No identity, no SIGSTOP: an unrecorded start time could never be matched at thaw time.
        let Some(starts) = world.lstart_of(all.as_slice()) else {
            let size = all.as_slice().len();
            world.log(format!("[freeze] refused \"{command}\": ps did not answer with the start times of its {size} pids; nothing signalled"));
            return false;
        };
        let Some(root_lstart) = starts.get(&root_pid).filter(|l| !l.is_empty()) else {
            world.log(format!("[freeze] refused \"{command}\": its root (pid {root_pid}) is already gone"));
            return false;
        };
        let root_ref = LedgerPidRef { pid: root_pid, lstart: root_lstart.clone() };
        let now = world.now();
        let tree_id = format!("{root_pid}-{}-{now}", candidate.root.session_key);
        let head = LedgerTreeHead { tree_id: tree_id.clone(), session_key: candidate.root.session_key.clone(), frozen_at: now, root: root_ref.clone() };
        world.begin(head);

        let children: Vec<i64> = table.iter().filter(|r| r.ppid == root_pid).map(|r| r.pid).collect();
        let first_groups: Vec<Group> = groups.iter().filter(|g| g.pgid == root_pid || children.contains(&g.pgid)).cloned().collect();
        let mut first = Pids::default();
        first.insert(root_pid);
        first.extend(children.iter().copied());
        first.extend(first_groups.iter().flat_map(|g| g.members.iter().copied()));
        let rest: Vec<i64> = tree.iter().copied().filter(|p| !first.contains(p)).collect();
        let rest_groups: Vec<Group> = groups.iter().filter(|g| !first_groups.contains(g) && rest.contains(&g.pgid)).cloned().collect();

        let mut stopped: Vec<i64> = Vec::new();
        let mut batches: Vec<LedgerBatch> = Vec::new();
        // Root first, so the driver stops issuing work before its browser stops.
        let mut plan: Vec<(Vec<i64>, Vec<Group>)> = vec![(first.as_slice().to_vec(), first_groups)];
        if !rest.is_empty() {
            plan.push((rest, rest_groups));
        }
        if !candidate.xpc_pids.is_empty() {
            plan.push((candidate.xpc_pids.clone(), Vec::new()));
        }
        for (all_pids, all_groups) in plan {
            let pids: Vec<i64> = all_pids.into_iter().filter(|p| starts.contains_key(p)).collect();
            let of_batch: Vec<Group> = all_groups.into_iter().filter(|g| starts.contains_key(&g.pgid)).collect();
            if pids.is_empty() && of_batch.is_empty() {
                continue;
            }
            let lstart = |pid: &i64| starts.get(pid).cloned().unwrap_or_default();
            let batch = LedgerBatch {
                groups: of_batch.iter().map(|g| LedgerGroupRef { pgid: g.pgid, leader_lstart: lstart(&g.pgid) }).collect(),
                pids: pids.iter().map(|p| LedgerPidRef { pid: *p, lstart: lstart(p) }).collect(),
            };
            // On disk first: the other order can leave a stopped pid nobody knows about.
            world.add_batch(&tree_id, batch.clone());
            batches.push(batch);
            let list = |v: Vec<i64>| v.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
            world.log(format!(
                "[freeze] batch {} of \"{command}\" ({}): groups=[{}] pids=[{}] on disk, SIGSTOP",
                batches.len(),
                candidate.root.session_key,
                list(of_batch.iter().map(|g| g.pgid).collect()),
                list(pids.clone()),
            ));
            for g in &of_batch {
                world.signal(-g.pgid, true);
            }
            for pid in &pids {
                if !of_batch.iter().any(|g| g.members.contains(pid)) {
                    world.signal(*pid, true);
                }
            }
            stopped.extend(pids);
        }

        // Post-check: every signalled pid reads `T`, and no guarded pid does.
        let server = guard_roles_for(world, &table).server_pid;
        let guard_sample: Vec<i64> = guard.as_slice().iter().copied().filter(|p| *p != server).take(200).collect();
        let asked: Vec<i64> = stopped.iter().chain(&guard_sample).copied().collect();
        let mut failed = false;
        match world.stat_of(&asked) {
            None => world.log(format!(
                "[freeze] post-check of \"{command}\" skipped: ps did not answer; the guard was still checked before the first signal"
            )),
            Some(stats) => {
                let is_stopped = |p: &i64| stats.get(p).is_some_and(|s| s.starts_with('T'));
                if let Some(p) = guard_sample.iter().find(|p| is_stopped(p)) {
                    world.log(format!("[freeze] guard tripped: pid {p} reads T after the freeze of \"{command}\"; continuing everything, freezer off"));
                    self.disabled = true;
                    failed = true;
                } else {
                    let known: Vec<&i64> = stopped.iter().filter(|p| stats.contains_key(p)).collect();
                    if !known.is_empty() && !known.iter().any(|p| is_stopped(p)) {
                        world.log(format!(
                            "[freeze] no effect: none of the {} signalled pid(s) of \"{command}\" reads T; nothing is frozen",
                            known.len()
                        ));
                        self.no_effect_this_episode.insert(root_pid);
                        failed = true;
                    }
                }
            }
        }
        if failed {
            for pid in stopped.iter().rev() {
                world.signal(*pid, false);
            }
            for g in &groups {
                world.signal(-g.pgid, false);
            }
            world.release(&tree_id);
            return false;
        }

        let at = world.now();
        let n = world.bump_count(&root_ref, at);
        let frozen = FrozenTree {
            tree_id,
            root: candidate.root.clone(),
            batches,
            frozen_at: at,
            n,
            footprint_gb: candidate.footprint_gb,
            resident_gb_at_freeze: candidate.resident_gb,
            held_gb_at_freeze: held.held_gb,
            pages_at_freeze: swap.pages_read_back_per_s,
            debt_at_freeze: swap.debt_gb_per_min,
            effect_already_read: false,
        };
        let view = frozen.view();
        self.frozen.push(frozen);
        self.last_freeze_at = Some(at);
        world.on_freeze_tree(&candidate.root);
        let xpc: Vec<String> = candidate.xpc_pids.iter().map(i64::to_string).collect();
        let kind = match candidate.root.kind {
            ToolRootKind::ClaudeBackground => "claude-background",
            ToolRootKind::Native => "native",
        };
        let signs = world.swap_signs(swap);
        world.log(format!(
            "[freeze] froze \"{command}\": tree {} GB footprint, {} GB resident, {} core, {} pids + {} XPC [{}], {kind}; {signs}; thaw by {}; guard disjoint; freeze {n} of {FREEZES_PER_TREE}",
            gb(Some(candidate.footprint_gb)),
            gb(Some(candidate.resident_gb)),
            jsish::to_fixed(candidate.cpu_cores, 2),
            candidate.tree_pids.len(),
            xpc.len(),
            xpc.join(","),
            iso_time(at + FREEZE_MAX_MS),
        ));
        world.announce(FreezeEvent::Frozen { view });
        if let Some(task) = candidate.root.task_id.as_deref().filter(|t| !t.is_empty()) {
            let text = format!(
                "Comando congelato, non fermato: {} e `{}` teneva {} GB. Riprende da solo quando c'è memoria, al più tardi fra 10 minuti. Un'operazione con un timeout in corso può scadere alla ripresa. Congelamento {n} di {FREEZES_PER_TREE}.", // allow-italian: board note, as in Bun
                world.swap_reason_it(swap),
                candidate.root.command,
                gb(Some(candidate.footprint_gb)),
            );
            world.note(task, &text);
        }
        true
    }

    /// One beat.
    pub fn tick(&mut self, world: &mut dyn FreezerWorld, swap: &SwapVerdict, held: &HeldMemory, brake: &Brake) {
        self.thawed_this_beat = false;
        self.thaw_pass(world, swap, held);
        if !swap.sustained {
            // Forgotten only after a real calm: swap flickers.
            let now = world.now();
            let since = *self.calm_since.get_or_insert(now);
            if now - since >= SWAP_EPISODE_CALM_MS {
                self.said_nothing = false;
                self.said_only_turn = false;
                self.said_exhausted = false;
                self.named.clear();
                self.no_effect_this_episode.clear();
                self.cpu_base.clear();
            }
            return;
        }
        if self.disabled {
            return;
        }
        self.calm_since = None;
        if self.thawed_this_beat {
            return;
        }
        let now = world.now();
        if self.last_freeze_at.is_some_and(|at| now - at < SWAP_ACTION_SPACING_MS) || brake.interrupted {
            return;
        }
        if !matches!(brake.skipped.as_deref(), Some("noHeavyRun" | "exhausted")) {
            return;
        }
        let Some(table) = world.process_table() else {
            world.log("[freeze] ps did not answer with a process table on this beat: nothing measured, nothing signalled".into());
            return;
        };
        let guard = guard_set(&table, &guard_roles_for(world, &table));
        let live: HashSet<i64> = table.iter().map(|r| r.pid).collect();
        world.prune_counts(&|pid| live.contains(&pid));
        self.named.retain(|pid, _| live.contains(pid));
        self.cpu_base.retain(|pid, _| live.contains(pid));
        let (candidates, foreground) = self.measure(world, &table, &guard);
        for (pid, command) in foreground {
            let text = format!("[freeze] skipped \"{}\" (pid {pid}): foreground Bash, never frozen", line(&command));
            self.log_once(world, pid, "foreground", text, "");
        }
        let sessions_here: HashSet<&str> = candidates.iter().map(|c| c.root.session_key.as_str()).collect();
        let in_flight = world.our_work_in_flight().map(|n| n.max(sessions_here.len()).max(candidates.len()));
        let mut open: Vec<&FreezeCandidate> = candidates.iter().collect();
        // A tree serving somebody outside itself is skipped for the next one.
        let picked = loop {
            let victim = match pick_victim(&open, in_flight) {
                Ok(victim) => victim,
                Err(why) => break Err(why),
            };
            let all: Vec<i64> = victim.tree_pids.iter().chain(&victim.xpc_pids).copied().collect();
            let peers = world.outside_peers(&all);
            if peers.as_ref().is_some_and(Vec::is_empty) {
                break Ok(victim);
            }
            let command = line(&victim.root.command);
            let (text, fact) = match &peers {
                None => (
                    format!("[freeze] skipped \"{command}\": lsof did not answer, so who is connected to it was never measured"),
                    "mute".to_string(),
                ),
                Some(p) => (format!("[freeze] skipped \"{command}\": {} established peer(s) outside its tree", p.len()), p.len().to_string()),
            };
            self.log_once(world, victim.root.pid, "peers", text, &fact);
            open.retain(|c| !std::ptr::eq(*c, victim));
        };
        match picked {
            Ok(victim) => {
                self.freeze(world, victim, swap, held);
            }
            Err("exhausted") if !self.said_exhausted => {
                self.said_exhausted = true;
                world.log(format!("[freeze] every candidate has been frozen {FREEZES_PER_TREE} times on this incarnation: it runs to the end"));
            }
            Err("onlyTurn") if !self.said_only_turn => {
                self.said_only_turn = true;
                world.log("[freeze] swap sustained, but the only work of Topics in flight is this tree: stopping it frees nothing of the others, not frozen".into());
            }
            Err("belowFloor") if !self.said_nothing => {
                self.said_nothing = true;
                world.log(format!(
                    "[freeze] swap sustained, brake had nothing, no background or native agent command >= {FREEZE_MIN_GB} GB with CPU: nothing to freeze"
                ));
            }
            Err(_) => {}
        }
    }

    /// The session is being stopped or killed: continue its trees first.
    pub fn release(&mut self, world: &mut dyn FreezerWorld, session_key: &str) {
        while let Some(index) = self.frozen.iter().position(|t| t.root.session_key == session_key) {
            self.thaw(world, index, "owner gone");
        }
    }

    pub fn thaw_all(&mut self, world: &mut dyn FreezerWorld, reason: &str) {
        while !self.frozen.is_empty() {
            self.thaw(world, 0, reason);
        }
    }

    pub fn views(&self) -> Vec<SwapFreezeView> {
        self.frozen.iter().map(FrozenTree::view).collect()
    }

    pub fn is_hold(&self, session_key: &str) -> bool {
        self.frozen.iter().any(|t| t.root.session_key == session_key)
    }

    /// How much of the time since `since` this session spent frozen.
    pub fn frozen_ms_since(&self, session_key: &str, since: i64, now: i64) -> i64 {
        let past: i64 = self.history.get(session_key).map_or(0, |spans| spans.iter().map(|(from, to)| (now.min(*to) - since.max(*from)).max(0)).sum());
        let current: i64 = self.frozen.iter().filter(|t| t.root.session_key == session_key).map(|t| (now - t.frozen_at.max(since)).max(0)).sum();
        past + current
    }

    pub fn frozen_count(&self) -> usize {
        self.frozen.len()
    }

    pub fn frozen_gb(&self) -> f64 {
        self.frozen.iter().fold(0.0, |sum, t| sum + t.footprint_gb)
    }

    pub fn last_action_at(&self) -> Option<i64> {
        self.last_freeze_at
    }
}
