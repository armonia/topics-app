//! The round of `server/services/worktree-idle-sweep.ts`: decide, then ask
//! everything again right before a removal. `git worktree remove` is never forced.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::ser::SerializeMap;
use serde::{Serialize, Serializer};
use topics_server_core::js;

use super::disk::{filled, process_env, quiet_git, real_text, topics_home, Env};
use super::gate::{CleanupGate, KeptFolder};
use super::saved::CleanupFolder;
use super::idle::*;
use super::processes::{open_inside, open_paths_probe};
use super::salvage::salvage_checkout;
use super::slim::*;
use crate::lifecycle::{lock_owned, read_lock_off_disk, unlock_owned, OWNER_LOCK_PREFIX};
use crate::ports::WorktreePorts;

/// How many times each reason was met, in the order first met.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ReasonCounts(pub Vec<(SkipReason, usize)>);

impl ReasonCounts {
    fn bump(&mut self, reason: SkipReason) {
        match self.0.iter_mut().find(|(known, _)| *known == reason) {
            Some(entry) => entry.1 += 1,
            None => self.0.push((reason, 1)),
        }
    }
    fn text(&self) -> String {
        let listed: Vec<String> = self.0.iter().map(|(reason, n)| format!("{} {n}", reason.as_str())).collect();
        if listed.is_empty() { "none".into() } else { listed.join(", ") }
    }
}

impl Serialize for ReasonCounts {
    fn serialize<S: Serializer>(&self, out: S) -> Result<S::Ok, S::Error> {
        let mut map = out.serialize_map(Some(self.0.len()))?;
        for (reason, n) in &self.0 {
            map.serialize_entry(reason.as_str(), n)?;
        }
        map.end()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovedReport {
    pub count: usize,
    pub bytes: u64,
    /// The part of `bytes` that only moved to the Trash, so it is not in `freed_bytes`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_trash_bytes: Option<u64>,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlimmedReport {
    pub worktrees: usize,
    pub dirs: usize,
    pub bytes: u64,
    pub cargo_cleaned: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Flagged {
    pub path: String,
    pub branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SweepError {
    pub path: String,
    pub message: String,
}

/// What a round freed and what it left, with the reason. The hub reads this file.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepReport {
    pub version: u32,
    pub started_at: String,
    /// Why the round is switched off.
    pub off: Option<String>,
    pub finished_at: String,
    pub apply: bool,
    pub policy: IdlePolicy,
    pub worktrees: usize,
    pub removed: RemovedReport,
    pub slimmed: SlimmedReport,
    pub freed_bytes: u64,
    /// Folders the cleanup gate kept, each with its reason.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unsaved: Vec<KeptFolder>,
    pub skipped: ReasonCounts,
    pub removal_blocked: ReasonCounts,
    pub flagged: Vec<Flagged>,
    pub errors: Vec<SweepError>,
}

/// What a round does beside asking; the defaults are the nightly job's.
pub trait SweepHost: IdleHost {
    fn slim(&self, ports: &dyn WorktreePorts, path: &str) -> SlimResult {
        let skip = slim_skip(&process_env);
        slim_worktree(&|name| ports.is_precious(name), Path::new(path), &skip, &SlimOptions { sibling_proofs: true, cargo: resolve_cargo(&process_env) })
    }
    /// Asked again right before a removal; `None` when it cannot tell.
    fn open_paths(&self) -> Option<Vec<String>> {
        open_paths_probe()
    }
    fn stop_inside(&self, _names: &[String]) {}
    /// The last word: false leaves the worktree.
    fn before_remove(&self, _entry: &WorktreeEntry) -> Result<bool, String> {
        Ok(true)
    }
    fn remove(&self, entry: &WorktreeEntry) -> bool {
        quiet_git(&entry.repo, &["worktree", "remove", &entry.path]).0 == 0
    }
    fn log(&self, _line: &str) {}
}

pub struct SweepOptions<'a> {
    pub now_ms: i64,
    pub policy: IdlePolicy,
    /// False only says what would go.
    pub apply: bool,
    /// `worktree_gc_mode` is `list`: the round only counts, whatever `apply` says.
    /// Asked again before every folder, so that a switch mid-round holds.
    pub list_only: &'a dyn Fn() -> bool,
    /// The open paths of the whole round; `None` when the probe failed.
    pub open_paths: Option<Vec<String>>,
    /// Topics' own locks do not hold a worktree.
    pub unlock_topics_locks: bool,
    pub env: Env<'a>,
    /// Where the `disabled` file is looked for; the report folder by default.
    pub switch_dir: Option<PathBuf>,
    /// The cleanup gate (`gate.rs`): asked before a folder is touched and again
    /// right before it goes, and the one that takes it away. In `saved` a kept
    /// worktree stays whole, not slimmed.
    pub gate: Option<&'a CleanupGate>,
}

pub fn slim_skip(env: Env) -> Skip {
    parse_slim_skip(env("TOPICS_WORKTREE_SLIM_SKIP").as_deref())
}

pub fn sweep_report_dir(env: Env) -> PathBuf {
    filled(env, "TOPICS_WORKTREE_SWEEP_DIR").map_or_else(|| topics_home(env).join("worktree-sweep"), PathBuf::from)
}

/// Why the sweep is off, without touching the code: the environment or a file.
pub fn idle_sweep_off_reason(env: Env, dir: &Path) -> Option<String> {
    let raw = env("TOPICS_WORKTREE_IDLE_SWEEP").unwrap_or_default();
    if ["off", "0", "false", "no"].contains(&raw.trim().to_lowercase().as_str()) {
        return Some(format!("TOPICS_WORKTREE_IDLE_SWEEP={raw}"));
    }
    let file = dir.join("disabled");
    file.exists().then(|| format!("{} exists", file.display()))
}

struct Round<'a> {
    ports: &'a dyn WorktreePorts,
    host: &'a dyn SweepHost,
    options: &'a SweepOptions<'a>,
    report: SweepReport,
}

pub fn run_idle_sweep(ports: &dyn WorktreePorts, host: &dyn SweepHost, entries: &[WorktreeEntry], options: &SweepOptions) -> SweepReport {
    let dir = options.switch_dir.clone().unwrap_or_else(|| sweep_report_dir(options.env));
    let report = SweepReport {
        version: 1,
        started_at: js::iso_time(options.now_ms),
        off: idle_sweep_off_reason(options.env, &dir),
        finished_at: String::new(),
        apply: options.apply && !(options.list_only)(),
        policy: options.policy,
        worktrees: entries.len(),
        removed: RemovedReport::default(),
        slimmed: SlimmedReport::default(),
        freed_bytes: 0,
        unsaved: Vec::new(),
        skipped: ReasonCounts::default(),
        removal_blocked: ReasonCounts::default(),
        flagged: Vec::new(),
        errors: Vec::new(),
    };
    let mut round = Round { ports, host, options, report };
    if let Some(off) = &round.report.off {
        host.log(&format!("idle sweep switched off ({off}): nothing touched"));
    } else {
        for entry in entries {
            round.one(entry);
        }
    }
    let mut report = round.report;
    report.freed_bytes = report.removed.bytes - report.removed.in_trash_bytes.unwrap_or(0) + report.slimmed.bytes;
    report.finished_at = js::iso_time(js::now_ms());
    report
}

impl Round<'_> {
    fn acts(&self) -> bool {
        self.options.apply && !(self.options.list_only)()
    }

    fn error(&mut self, path: &str, message: impl Into<String>) {
        self.report.errors.push(SweepError { path: path.to_owned(), message: message.into() });
    }

    fn slim(&mut self, path: &str) {
        if self.options.gate.is_some_and(CleanupGate::saved_only) {
            return;
        }
        if !self.acts() {
            self.report.slimmed.worktrees += 1;
            return;
        }
        let done = self.host.slim(self.ports, path);
        if !done.removed.is_empty() {
            let slimmed = &mut self.report.slimmed;
            slimmed.worktrees += 1;
            slimmed.dirs += done.removed.len();
            slimmed.bytes += done.bytes;
            slimmed.cargo_cleaned += done.removed.iter().filter(|d| d.via == SlimVia::Cargo).count();
            let names: Vec<&str> = done.removed.iter().map(|d| d.rel_path.as_str()).collect();
            self.host.log(&format!("slimmed {path}: {} ({} bytes)", names.join(", "), done.bytes));
        }
        for error in done.errors {
            let at = Path::new(path).join(&error.rel_path);
            self.error(&at.to_string_lossy(), error.message);
        }
    }

    fn one(&mut self, e: &WorktreeEntry) {
        let lock = (e.locked && self.options.unlock_topics_locks).then(|| read_lock_off_disk(Path::new(&e.path))).flatten();
        let own_lock = lock.filter(|l| l.locked_by_topics()).and_then(|l| l.lock_reason);
        let candidate = WorktreeEntry { locked: e.locked && own_lock.is_none(), ..e.clone() };
        let o = self.options;
        let facts = collect_idle_facts(&candidate, self.host, o.open_paths.as_deref(), o.now_ms, &o.policy);
        match decide_idle(&facts, o.now_ms, &o.policy) {
            IdleDecision::Flag => {
                self.report.flagged.push(Flagged { path: e.path.clone(), branch: e.branch.clone() });
                self.host.log(&format!("flagged {}: commits not on origin and not in main", e.path));
            }
            IdleDecision::Skip { reason } => self.report.skipped.bump(reason),
            IdleDecision::Slim { blocked } => {
                if let Some(reason) = blocked {
                    self.report.removal_blocked.bump(reason);
                }
                self.slim(&e.path);
            }
            IdleDecision::Remove if !self.acts() => {
                self.report.removed.count += 1;
                self.report.removed.paths.push(e.path.clone());
            }
            IdleDecision::Remove => {
                let mut unlocked = false;
                if let Err(error) = self.remove(e, &candidate, own_lock.as_deref(), &mut unlocked) {
                    self.error(&e.path, error);
                }
                // Whatever stopped the removal, a worktree that stays gets its lock back.
                let label = own_lock.as_deref().and_then(|l| l.strip_prefix(OWNER_LOCK_PREFIX)).filter(|_| unlocked);
                if let Some(label) = label {
                    let path = Path::new(&e.path);
                    if path.exists() && !lock_owned(Path::new(&e.repo), path, label) {
                        self.error(&e.path, "git worktree lock could not be restored");
                    }
                }
            }
        }
    }

    /// True when the gate keeps the folder, written in the report.
    fn stays(&mut self, path: &str, why: Option<String>) -> bool {
        let Some(reason) = why else { return false };
        self.report.skipped.bump(SkipReason::NotFullySaved);
        self.report.unsaved.push(KeptFolder { path: path.to_owned(), reason });
        true
    }

    /// `unlocked` stays true while the worktree is there without its lock.
    fn remove(&mut self, e: &WorktreeEntry, candidate: &WorktreeEntry, own_lock: Option<&str>, unlocked: &mut bool) -> Result<(), String> {
        let o = self.options;
        let bytes = directory_size_bytes(Path::new(&e.path));
        // Minutes may have passed since the first look: every fact is asked again.
        match decide_idle(&collect_idle_facts(candidate, self.host, Some(&[]), o.now_ms, &o.policy), o.now_ms, &o.policy) {
            IdleDecision::Remove => {}
            IdleDecision::Skip { reason } => {
                self.report.skipped.bump(reason);
                return Ok(());
            }
            IdleDecision::Slim { blocked: Some(reason) } => {
                self.report.removal_blocked.bump(reason);
                return Ok(());
            }
            _ => return Ok(()),
        }
        // Before anything is stopped or written for it: a folder in use, or not saved in full, is left as it is.
        let folder = CleanupFolder { path: e.path.clone(), repo: e.repo.clone(), branch: e.branch.clone(), id: None, closed_card: None };
        if self.stays(&e.path, o.gate.and_then(|gate| gate.unsaved(&folder, false))) {
            return Ok(());
        }
        let names = [e.path.clone(), real_text(&e.path)];
        // Saved first: when it cannot be, nobody inside is stopped for a folder that stays.
        let (path, repo) = (Path::new(&e.path), Path::new(&e.repo));
        if let Some(unsaved) = salvage_checkout(path, repo) {
            return Err(unsaved);
        }
        self.host.stop_inside(&names);
        // Again for what they left behind while stopping; it writes nothing when nothing is new.
        if let Some(unsaved) = salvage_checkout(path, repo) {
            return Err(unsaved);
        }
        if self.stays(&e.path, o.gate.and_then(|gate| gate.unsaved(&folder, false))) {
            return Ok(());
        }
        if let Some(reason) = own_lock {
            if !unlock_owned(Path::new(&e.repo), Path::new(&e.path), |now| now.lock_reason.as_deref() == Some(reason)) {
                self.report.skipped.bump(SkipReason::Locked);
                return Ok(());
            }
            *unlocked = true;
        }
        let Some(open) = self.host.open_paths() else {
            self.report.skipped.bump(SkipReason::ProcessProbeFailed);
            return Ok(());
        };
        if open_inside(&open, &names) {
            self.report.skipped.bump(SkipReason::OpenProcess);
            return Ok(());
        }
        if !self.host.before_remove(e)? {
            return Ok(());
        }
        match o.gate {
            Some(gate) => {
                if self.stays(&e.path, gate.remove(&folder)) {
                    return Ok(());
                }
                *self.report.removed.in_trash_bytes.get_or_insert(0) += bytes;
            }
            None if !self.host.remove(e) => return Err("git worktree remove refused".into()),
            None => {}
        }
        *unlocked = false;
        self.report.removed.count += 1;
        self.report.removed.bytes += bytes;
        self.report.removed.paths.push(e.path.clone());
        self.host.log(&format!("removed {} ({bytes} bytes), branch {} kept", e.path, e.branch.as_deref().unwrap_or("(detached)")));
        Ok(())
    }
}

/// Writes `last.json` whole and adds a line to `history.jsonl`.
pub fn write_sweep_report(report: &SweepReport, dir: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let last = dir.join("last.json");
    let draft = dir.join(format!("last.json.{}.tmp", std::process::id()));
    std::fs::write(&draft, format!("{}\n", serde_json::to_string_pretty(report)?))?;
    std::fs::rename(&draft, &last)?;
    let mut history = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("history.jsonl"))?;
    history.write_all(format!("{}\n", serde_json::to_string(report)?).as_bytes())?;
    Ok(last)
}

pub fn summarize_sweep(r: &SweepReport) -> String {
    if let Some(off) = &r.off {
        return format!("idle sweep switched off ({off}): {} worktrees, nothing touched", r.worktrees);
    }
    let flagged: String = r.flagged.iter().map(|f| format!("\n    {} {}", f.path, f.branch.as_deref().unwrap_or("(detached)"))).collect();
    let mut lines = vec![
        format!(
            "idle sweep{}: {} worktrees, idle > {} d removes, > {} h slims",
            if r.apply { "" } else { " (dry run)" },
            r.worktrees,
            r.policy.remove_after_days,
            r.policy.slim_after_hours
        ),
        format!(
            "  removed {} ({}{}), slimmed {} worktrees / {} folders ({}, {} by cargo clean), freed {}",
            r.removed.count,
            format_mb(r.removed.bytes),
            r.removed.in_trash_bytes.filter(|b| *b > 0).map_or_else(String::new, |b| format!(", {} of it in the Trash: free only once emptied, and Topics never empties it", format_mb(b))),
            r.slimmed.worktrees,
            r.slimmed.dirs,
            format_mb(r.slimmed.bytes),
            r.slimmed.cargo_cleaned,
            format_mb(r.freed_bytes)
        ),
        format!("  skipped: {}", r.skipped.text()),
        format!("  slimmed but kept: {}", r.removal_blocked.text()),
        format!("  flagged (commits not published): {}{flagged}", r.flagged.len()),
    ];
    if !r.errors.is_empty() {
        let errors: String = r.errors.iter().map(|e| format!("\n    {}: {}", e.path, e.message)).collect();
        lines.push(format!("  errors: {}{errors}", r.errors.len()));
    }
    lines.join("\n")
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn the_sweep_report_goes_where_the_variable_says() {
        let env = |name: &str| (name == "TOPICS_WORKTREE_SWEEP_DIR").then(|| "/reports".to_string());
        assert_eq!(sweep_report_dir(&env), PathBuf::from("/reports"));
        assert!(sweep_report_dir(&|_| None).ends_with("worktree-sweep"));
        let skipped = |name: &str| (name == "TOPICS_WORKTREE_SLIM_SKIP").then(|| "node_modules".to_string());
        assert_ne!(format!("{:?}", slim_skip(&skipped)), format!("{:?}", slim_skip(&|_| None)));
    }
}
