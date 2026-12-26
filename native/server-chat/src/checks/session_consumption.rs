//! `server/services/session-consumption.ts`: what each live session costs. It
//! joins the process table, the token counters and the card, chat or terminal a
//! session is. One service per process: the rate tracker and the cache are memory.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, PoisonError};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use super::session_attribution::*;
use super::session_rate::{RateTracker, RATE_WINDOW_MS};
use super::shared_session_consumption::*;
use super::util::{parse_date, round, round1};
use crate::ports::ConsumptionDeps;

const ACTIVE_WITHIN_MS: i64 = 60_000;
const CACHE_MS: i64 = 2_000;
const FORGET_AFTER_MS: i64 = 10 * 60_000;
const TOP_PROCS: usize = 5;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumptionTask {
    pub id: String,
    pub text: String,
    pub project_id: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    #[serde(default)]
    pub assigned_topic_id: Option<String>,
    #[serde(default)]
    pub in_progress_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub agent_tokens: f64,
    #[serde(default)]
    pub awaiting_answer: bool,
    #[serde(default)]
    pub from: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumptionTopic {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub project_path: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    /// Says which chats are channels.
    #[serde(default)]
    pub icon: Option<String>,
}

/// A running sub-agent: what it costs folds into whoever spawned it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentLink {
    pub key: String,
    pub parent_key: String,
    pub name: String,
    #[serde(default)]
    pub machine: Option<String>,
    #[serde(default)]
    pub started_at: Option<i64>,
}

/// The key that registered a head, and whether it is the agent itself or a command of it.
pub struct HeadInfo {
    pub key: String,
    pub agent: bool,
}

pub struct IdleRow {
    pub key: String,
    pub title: String,
    pub project: Option<String>,
    pub topic_key: Option<String>,
}

/// One computation with what the tree needs to nest it.
pub struct ConsumptionReading {
    pub answer: ConsumptionAnswer,
    pub attribution: Option<Attribution>,
    pub topics: IndexMap<String, ConsumptionTopic>,
    /// Card unit -> its chat's session key.
    pub card_chats: HashMap<String, String>,
    pub heads: HashMap<i64, HeadInfo>,
    pub subagents: Vec<SubagentLink>,
    pub idle: Vec<IdleRow>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ConsumptionTable {
    pub rows: Vec<AttrRow>,
    pub roots: Vec<AttrRoot>,
    pub cores: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReading {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_read_tokens: f64,
    pub cache_write_tokens: f64,
    pub billable_tokens: f64,
    /// `native` or `transcript`.
    #[serde(default)]
    pub source: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOwner {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub topic_id: Option<String>,
    #[serde(default)]
    pub parent_session_key: Option<String>,
    pub created_at: String,
    #[serde(default)]
    pub busy: bool,
    #[serde(default)]
    pub pid: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnedPid {
    pub session_key: String,
    pub pid: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteReport {
    #[serde(default)]
    pub machine: Option<String>,
    pub jobs: Vec<RemoteJob>,
    pub load: RemoteLoad,
}

/// The cards measured by the last computation (`lib/card-live-weight.ts`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardLoadSample {
    pub task_id: String,
    #[serde(rename = "memMB")]
    pub mem_mb: f64,
    pub cpu_pct: Option<f64>,
    pub pids: Vec<i64>,
}

#[derive(Clone)]
struct Candidate {
    key: String,
    kind: &'static str,
    task: Option<ConsumptionTask>,
    topic_key: Option<String>,
    terminal_name: Option<String>,
    started_at: Option<i64>,
    busy: bool,
    command: bool,
}

#[derive(Default)]
struct State {
    tracker: RateTracker,
    cache: Option<(i64, ConsumptionAnswer, String)>,
    last_card_loads: Vec<CardLoadSample>,
}

#[derive(Default)]
pub struct SessionConsumptionService {
    /// Held across a computation: whoever reads meanwhile gets the cached answer after it.
    state: Mutex<State>,
}

impl SessionConsumptionService {
    pub fn card_loads(&self) -> Vec<CardLoadSample> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner).last_card_loads.clone()
    }

    pub fn read(&self, deps: &dyn ConsumptionDeps, remote: Option<&RemoteReport>) -> ConsumptionAnswer {
        let remote_key = remote.and_then(|r| serde_json::to_string(r).ok()).unwrap_or_default();
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((at, answer, key)) = &state.cache {
            if *key == remote_key && deps.now() - at < CACHE_MS {
                return answer.clone();
            }
        }
        let answer = compute(&mut state, deps, remote, deps.table()).answer;
        state.cache = Some((deps.now(), answer.clone(), remote_key));
        answer
    }

    /// The computation on a table of the caller's: the tree measures its own window.
    pub fn compute(&self, deps: &dyn ConsumptionDeps, table: ConsumptionTable) -> ConsumptionReading {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        compute(&mut state, deps, None, Some(table))
    }
}

/// The unit a session key belongs to: a sub-agent folds into its coordinator, a
/// topic's terminal into the topic, a bound topic into its card.
fn unit_of(key: &str, depth: u8, spawned: &HashMap<String, String>, terminals: &IndexMap<String, TerminalOwner>, cards: &IndexMap<String, String>, deps: &dyn ConsumptionDeps) -> String {
    if let Some(parent) = spawned.get(key).filter(|p| !p.is_empty() && depth < 4) {
        return unit_of(parent, depth + 1, spawned, terminals, cards, deps);
    }
    if let Some(term) = terminals.get(key).filter(|_| depth < 4) {
        if let Some(parent) = term.parent_session_key.as_deref().filter(|p| !p.is_empty()) {
            return unit_of(parent, depth + 1, spawned, terminals, cards, deps);
        }
        if let Some(topic) = term.topic_id.as_deref().filter(|t| !t.is_empty()) {
            return unit_of(&deps.topic_session_key(topic), depth + 1, spawned, terminals, cards, deps);
        }
        return format!("terminal:{}", term.id);
    }
    cards.get(key).map(|id| format!("card:{id}")).unwrap_or_else(|| key.to_string())
}

fn compute(state: &mut State, deps: &dyn ConsumptionDeps, remote: Option<&RemoteReport>, table: Option<ConsumptionTable>) -> ConsumptionReading {
    let now = deps.now();
    let tasks = deps.tasks();
    let terminals = deps.terminals();

    let mut card_by_topic_key: IndexMap<String, String> = IndexMap::new();
    let mut task_by_id: IndexMap<String, &ConsumptionTask> = IndexMap::new();
    for t in &tasks {
        task_by_id.insert(t.id.clone(), t);
        if let Some(topic) = t.assigned_topic_id.as_deref().filter(|t| !t.is_empty()) {
            card_by_topic_key.insert(deps.topic_session_key(topic), t.id.clone());
        }
    }
    let terminal_by_id: IndexMap<String, TerminalOwner> = terminals.iter().map(|t| (t.id.clone(), t.clone())).collect();
    let subagents = deps.subagents();
    let spawned: HashMap<String, String> = subagents.iter().map(|s| (s.key.clone(), s.parent_key.clone())).collect();
    let unit = |key: &str| unit_of(key, 0, &spawned, &terminal_by_id, &card_by_topic_key, deps);

    let mut candidates: IndexMap<String, Candidate> = IndexMap::new();
    for t in &tasks {
        let key = format!("card:{}", t.id);
        candidates.insert(key.clone(), Candidate {
            key,
            kind: "card",
            task: Some(t.clone()),
            topic_key: t.assigned_topic_id.as_deref().filter(|t| !t.is_empty()).map(|id| deps.topic_session_key(id)),
            terminal_name: None,
            started_at: t.in_progress_at.as_deref().and_then(parse_date).or_else(|| t.updated_at.as_deref().and_then(parse_date)),
            busy: false,
            command: false,
        });
    }
    let touch = |candidates: &mut IndexMap<String, Candidate>, key: &str, busy: bool, command: bool, name: Option<&str>, started: Option<Option<i64>>| {
        let u = unit(key);
        if u.starts_with("card:") && !candidates.contains_key(&u) {
            return;
        }
        let terminal = u.starts_with("terminal:");
        let c = candidates.entry(u.clone()).or_insert_with(|| Candidate {
            key: u.clone(),
            kind: if terminal { "terminal" } else { "chat" },
            task: None,
            topic_key: u.starts_with("topic:").then(|| u.clone()),
            terminal_name: None,
            started_at: None,
            busy: false,
            command: false,
        });
        c.busy |= busy;
        c.command |= command;
        if let Some(name) = name {
            c.terminal_name = Some(name.to_string());
        }
        if let Some(started) = started {
            c.started_at = started;
        }
    };

    let mut heads: Vec<AttrHead> = Vec::new();
    let mut head_info: HashMap<i64, HeadInfo> = HashMap::new();
    let mut add_head = |key: &str, pid: i64, agent: bool| {
        heads.push(AttrHead { unit: unit(key), pid });
        head_info.entry(pid).or_insert_with(|| HeadInfo { key: key.to_string(), agent });
    };
    for s in deps.script_owners() {
        add_head(&s.session_key, s.pid, false);
        touch(&mut candidates, &s.session_key, false, false, None, None);
    }
    for c in deps.native_commands() {
        add_head(&c.session_key, c.pid, false);
        touch(&mut candidates, &c.session_key, false, true, None, None);
    }
    for t in &terminals {
        if let Some(pid) = t.pid {
            add_head(&t.id, pid, true);
        }
        let started = unit(&t.id).starts_with("terminal:").then(|| parse_date(&t.created_at));
        touch(&mut candidates, &t.id, t.busy, false, Some(&t.name), started);
    }
    for c in deps.cli_pids() {
        add_head(&c.session_key, c.pid, true);
        touch(&mut candidates, &c.session_key, false, false, None, None);
    }

    // Tokens first: the output counter is observed at every read, active or not.
    let mut tokens_of: IndexMap<String, Option<ConsumptionTokens>> = IndexMap::new();
    for c in candidates.values() {
        let usage = c.topic_key.as_deref().and_then(|k| deps.usage_of(k));
        let tokens = match usage {
            Some(u) if u.billable_tokens > 0.0 || u.source == "native" => Some(ConsumptionTokens {
                input: Some(u.input_tokens),
                output: Some(u.output_tokens),
                cache_read: Some(u.cache_read_tokens),
                cache_write: Some(u.cache_write_tokens),
                total: u.billable_tokens,
                source: u.source,
            }),
            _ => c.task.as_ref().filter(|t| t.agent_tokens > 0.0).map(|t| ConsumptionTokens {
                input: None,
                output: None,
                cache_read: None,
                cache_write: None,
                total: t.agent_tokens,
                source: "card".into(),
            }),
        };
        if let Some(out) = tokens.as_ref().and_then(|t| t.output) {
            state.tracker.observe(&c.key, out, now);
        }
        tokens_of.insert(c.key.clone(), tokens);
    }

    let tracker = &state.tracker;
    let live: Vec<&Candidate> = candidates
        .values()
        .filter(|c| c.kind == "card" || c.busy || c.command || tracker.grew_within(&c.key, now, ACTIVE_WITHIN_MS))
        .collect();
    let remote_name = |c: &Candidate| c.task.as_ref().and_then(|t| deps.remote_machine_name(t.machine_id.as_deref()));
    let live_keys: Vec<String> = live.iter().filter(|c| remote_name(c).is_none_or(|n| n.is_empty())).map(|c| c.key.clone()).collect();

    let unowned = deps.unowned_scripts();
    let responsible = |pid: i64| deps.responsible_of(pid);
    let attribution = table.as_ref().map(|t| {
        attribute_processes(&AttributionInput { rows: &t.rows, roots: &t.roots, heads: &heads, unowned: &unowned, units: &live_keys, responsible_of: &responsible })
    });
    let cores = table.as_ref().map_or(1.0, |t| t.cores).max(1.0);

    let mut topic_keys: Vec<String> = Vec::new();
    for c in candidates.values() {
        if let Some(k) = &c.topic_key {
            if !topic_keys.contains(k) {
                topic_keys.push(k.clone());
            }
        }
    }
    let topics = deps.topics_by_session_key(&topic_keys);

    let mut owners: Vec<JobOwnerCandidate> = Vec::new();
    let mut project_of: IndexMap<String, Option<String>> = IndexMap::new();
    let sends_from_here: HashSet<&String> = live_keys.iter().collect();
    for c in &live {
        let topic = c.topic_key.as_deref().and_then(|k| topics.get(k));
        let project = match &c.task {
            Some(t) => deps.project_name(Some(&t.project_id), None),
            None => deps.project_name(None, topic.and_then(|t| t.project_path.as_deref())),
        };
        project_of.insert(c.key.clone(), project.clone());
        if sends_from_here.contains(&c.key) {
            let board = match &c.task {
                Some(t) => Some(t.project_id.clone()),
                None => topic.and_then(|t| t.project_path.as_deref()).filter(|p| !p.is_empty()).map(|p| deps.project_id_for_path(p)),
            };
            owners.push(JobOwnerCandidate { key: c.key.clone(), board, name: project });
        }
    }
    let board_of = |path: &str| deps.project_id_for_path(path);
    let placed = remote.map(|r| attach_remote_jobs(&r.jobs, r.load, &job_owners(&owners, &board_of)));

    let mut sessions: Vec<SessionConsumption> = live
        .iter()
        .map(|c| {
            let load = attribution.as_ref().and_then(|a| a.units.get(&c.key));
            let topic = c.topic_key.as_deref().and_then(|k| topics.get(k));
            let machine = remote_name(c);
            let measured = load.filter(|_| machine.is_none());
            let shared_kb = measured.map_or(0.0, |l| l.shares.iter().fold(0.0, |s, x| s + x.kb));
            let mut cpu = measured.and_then(|l| l.own_cpu);
            for share in measured.into_iter().flat_map(|l| &l.shares) {
                cpu = add_cpu(cpu, share.cpu);
            }
            let tokens = tokens_of.get(&c.key).cloned().flatten();
            let tps = tokens.as_ref().and_then(|t| t.output).and_then(|_| tracker.rate(&c.key, now));
            let turn_start = c.topic_key.as_deref().and_then(|k| deps.turn_started_at(k));
            let title = match &c.task {
                Some(t) => t.text.clone(),
                None => topic.map(|t| t.name.clone()).or_else(|| c.terminal_name.clone()).unwrap_or_else(|| c.key.clone()),
            };
            let awaiting = c.task.as_ref().is_some_and(|t| t.awaiting_answer);
            SessionConsumption {
                key: c.key.clone(),
                kind: c.kind,
                title,
                project: project_of.get(&c.key).cloned().flatten(),
                model: c.task.as_ref().and_then(|t| t.model.clone()).or_else(|| topic.and_then(|t| t.model.clone())),
                state: if awaiting { "waiting" } else { "working" },
                started_at: c.started_at.or(turn_start).or_else(|| tracker.first_seen(&c.key)),
                card_id: c.task.as_ref().map(|t| t.id.clone()),
                board_id: c.task.as_ref().map(|t| t.project_id.clone()),
                machine,
                tokens,
                tps: tps.map(round1),
                mem_mb: measured.map(|l| round((l.own_kb + shared_kb) / 1024.0)),
                cpu_pct: cpu.map(|v| round1(v / cores)),
                own_mb: measured.map(|l| round(l.own_kb / 1024.0)),
                shares: measured
                    .into_iter()
                    .flat_map(|l| &l.shares)
                    .map(|x| ConsumptionShare { id: x.root.clone(), total_mb: round(x.total_kb / 1024.0), of: x.of, mb: round(x.kb / 1024.0), cpu_pct: x.cpu.map(|v| round1(v / cores)) })
                    .collect(),
                procs: measured
                    .into_iter()
                    .flat_map(|l| l.procs.iter().take(TOP_PROCS))
                    .map(|p| ConsumptionProc { name: p.name.clone(), count: p.count, mem_mb: round(p.mem_kb / 1024.0), cpu_pct: p.cpu.map(|v| round1(v / cores)) })
                    .collect(),
                remote: placed
                    .as_ref()
                    .and_then(|(by, _)| by.get(&c.key))
                    .into_iter()
                    .flatten()
                    .map(|r| ConsumptionRemote {
                        what: r.job.what.clone(),
                        place: remote.and_then(|x| x.machine.clone()),
                        who: r.job.who.clone(),
                        since: r.job.since,
                        of: r.of,
                        mem_mb: r.mem_mb.map(round),
                        cpu_pct: r.cpu_pct,
                    })
                    .collect(),
                awaiting,
                from: c.task.as_ref().and_then(|t| t.from.clone()),
            }
        })
        .collect();
    sessions.sort_by_key(|s| (s.started_at.is_none(), s.started_at));

    state.last_card_loads = sessions
        .iter()
        .filter_map(|s| {
            let task_id = s.card_id.clone()?;
            let mem_mb = s.mem_mb?;
            let pids = attribution.as_ref().and_then(|a| a.units.get(&s.key)).map(|u| u.own_pids.clone()).unwrap_or_default();
            Some(CardLoadSample { task_id, mem_mb, cpu_pct: s.cpu_pct, pids })
        })
        .collect();

    let (mut idle_sessions, mut idle_kb, mut stranded_kb, mut stranded_processes) = (0usize, 0.0, 0.0, 0usize);
    let mut stranded_cpu: Option<f64> = None;
    let mut idle: Vec<IdleRow> = Vec::new();
    if let Some(a) = &attribution {
        let live_set: HashSet<&String> = live.iter().map(|c| &c.key).collect();
        let measured: HashSet<&String> = live_keys.iter().collect();
        for (key, u) in &a.units {
            if u.own_processes == 0 {
                continue;
            }
            if live_set.contains(key) {
                if !measured.contains(key) {
                    stranded_kb += u.own_kb;
                    stranded_processes += u.own_processes;
                    stranded_cpu = add_cpu(stranded_cpu, u.own_cpu);
                }
                continue;
            }
            idle_sessions += 1;
            idle_kb += u.own_kb;
            let c = candidates.get(key);
            let topic_key = c.and_then(|c| c.topic_key.clone());
            let topic = topic_key.as_deref().and_then(|k| topics.get(k));
            idle.push(IdleRow {
                key: key.clone(),
                title: topic.map(|t| t.name.clone()).or_else(|| c.and_then(|c| c.terminal_name.clone())).unwrap_or_else(|| key.clone()),
                project: deps.project_name(None, topic.and_then(|t| t.project_path.as_deref())),
                topic_key,
            });
        }
    }
    let loose_cpu = attribution.as_ref().and_then(|a| a.unattributed.cpu);
    let rest_cpu = if loose_cpu.is_none() && stranded_cpu.is_none() { None } else { Some(loose_cpu.unwrap_or(0.0) + stranded_cpu.unwrap_or(0.0)) };
    let loose_kb = attribution.as_ref().map_or(0.0, |a| a.unattributed.kb);
    let loose_processes = attribution.as_ref().map_or(0, |a| a.unattributed.processes);
    state.tracker.prune(now - FORGET_AFTER_MS);

    let sent = |j: &RemoteJob| SentJob { what: j.what.clone(), project: j.project.clone(), repo: j.repo.clone(), who: j.who.clone(), since: j.since };
    let answer = ConsumptionAnswer {
        at: now,
        window_s: RATE_WINDOW_MS as f64 / 1000.0,
        rule: "equal",
        sessions,
        sent: remote.zip(placed.as_ref()).map(|(r, (_, unmatched))| ConsumptionSent { jobs: r.jobs.iter().map(sent).collect(), unplaced: unmatched.iter().map(sent).collect() }),
        unattributed: Unattributed {
            mem_mb: round((loose_kb + stranded_kb) / 1024.0),
            cpu_pct: rest_cpu.map(|v| round1(v / cores)),
            processes: loose_processes + stranded_processes,
        },
        idle: Idle { sessions: idle_sessions, mem_mb: round(idle_kb / 1024.0) },
    };
    let card_chats = candidates.values().filter(|c| c.task.is_some()).filter_map(|c| Some((c.key.clone(), c.topic_key.clone()?))).collect();
    ConsumptionReading { answer, attribution, topics, card_chats, heads: head_info, subagents, idle }
}
