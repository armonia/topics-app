//! What Codex asks the server ([`CodexHost`]). The parts Muse shares are on
//! [`Server`].

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{Map, Value};
use topics_server_agents_around::services::egress_proxy::shared_egress_proxy_env;
use topics_server_chat::checks::global_orchestrator_session::{is_eligible_global_orchestrator_session, is_global_orchestrator_session};
use topics_server_chat::external::chat_fork_store;
use topics_server_chat_around::incremental_jsonl_scan::{IncrementalJsonlScanner, ScanSpec};
use topics_server_core::rusqlite::{self, OptionalExtension};
use topics_server_metering::machine::job_quota::JobQuota;

use crate::api::{ChatMessage, ProviderUsage, UserInputSchema};
use crate::codex::ports::{BinSpec, BinaryProbe, CodexHost, CodexTurnDeadline, ForkOrigin, McpBridge, ProviderHold, QuotaReading, QuotaSample};
use crate::codex::title::{self, TitleState};
use crate::openai::ports::ApproveTaskIds;

use super::bins::Bins;
use super::turns::{silent, Activity, TURN_TIMEOUT};
use super::{env, filled_env, settings, HostContext};

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const TITLE_CACHE: usize = 256;

const CODEX_EFFORTS: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "ultra"];
const MUSE_EFFORTS: [&str; 8] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const EFFORT_TIERS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// The job quota of the metering area, when it is installed.
pub type QuotaSource = Arc<dyn Fn() -> Option<Arc<JobQuota>> + Send + Sync>;

/// The server as the command-line providers see it.
#[derive(Clone)]
pub struct Server {
    pub ctx: HostContext,
    pub bins: Arc<Bins>,
    pub quota: QuotaSource,
    titles: Arc<Mutex<IncrementalJsonlScanner<Titles>>>,
}

struct Titles;

impl ScanSpec for Titles {
    type State = TitleState;
    type Answer = TitleState;
    fn blank(&self) -> TitleState {
        TitleState::default()
    }
    fn scan_lines(&self, state: &mut TitleState, lines: &[&str]) {
        title::scan_lines(state, lines);
    }
    fn choose(&self, state: &TitleState) -> Option<TitleState> {
        Some(state.clone())
    }
}

/// `probeBinaryPath`: `<path> --version`, two seconds at most.
pub(crate) async fn probe(path: &str) -> BinaryProbe {
    let spawned = tokio::process::Command::new(path).arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn();
    let Ok(child) = spawned else { return BinaryProbe::default() };
    let found = |version| BinaryProbe { available: true, path: Some(path.to_string()), version };
    match tokio::time::timeout(PROBE_TIMEOUT, child.wait_with_output()).await {
        Ok(Ok(out)) => {
            let text = if out.stdout.is_empty() { out.stderr } else { out.stdout };
            found(parse_version(&String::from_utf8_lossy(&text)))
        }
        Ok(Err(_)) => BinaryProbe::default(),
        Err(_) => found(None),
    }
}

fn parse_version(output: &str) -> Option<String> {
    static ANSI: std::sync::LazyLock<Option<regex::Regex>> = std::sync::LazyLock::new(|| regex::Regex::new("\u{1b}\\[[0-9;]*m").ok());
    static VERSION: std::sync::LazyLock<Option<regex::Regex>> = std::sync::LazyLock::new(|| regex::Regex::new(r"v?[0-9]+\.[0-9]+(\.[0-9]+)?(-[0-9A-Za-z_.]+)?").ok());
    let clean = match ANSI.as_ref() {
        Some(ansi) => ansi.replace_all(output.trim(), "").into_owned(),
        None => output.trim().to_string(),
    };
    let first = clean.trim().split('\n').next()?.trim();
    let semver = VERSION.as_ref().and_then(|v| v.find(first)).map(|m| m.as_str());
    Some(semver.unwrap_or(first).to_string()).filter(|v| !v.is_empty())
}

struct Approve;

impl ApproveTaskIds for Approve {
    fn clean(&self, raw: &Value) -> Vec<String> {
        topics_server_tasks::side::cards::chat_approval::clean_approve_task_ids(raw)
    }
}

impl Server {
    pub fn new(ctx: HostContext, bins: Arc<Bins>, quota: QuotaSource) -> Self {
        Self { ctx, bins, quota, titles: Arc::new(Mutex::new(IncrementalJsonlScanner::new(Titles, TITLE_CACHE))) }
    }

    fn row<T>(&self, query: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<T>) -> Option<T> {
        self.ctx.db.read_blocking(query).ok()
    }

    /// `getTopicWorkspaceForSession`: the ready worktree, else the project folder.
    pub fn topic_workspace(&self, session_key: &str) -> Option<String> {
        let found = self.row(|db| {
            db.query_row(
                "SELECT t.project_path, w.abs_path, w.status FROM topics t LEFT JOIN worktrees w ON w.id = t.worktree_id WHERE t.session_key = ? LIMIT 1",
                [session_key],
                |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?)),
            )
            .optional()
        })??;
        let (project, worktree, status) = found;
        if let Some(path) = worktree.filter(|p| status.as_deref() == Some("ready") && Path::new(p).exists()) {
            return Some(path);
        }
        let mut path = project.filter(|p| !p.is_empty())?;
        if let Some(rest) = path.strip_prefix('~') {
            path = format!("{}{rest}", filled_env("HOME")?);
        }
        Path::new(&path).exists().then_some(path)
    }

    /// `isSpawnedChildSession`: a child that no person adopted.
    pub fn is_spawned_child(&self, session_key: &str) -> bool {
        let adopted = self.row(|db| {
            let found = |column: &str| {
                db.query_row(&format!("SELECT adopted_at FROM subagents WHERE {column} = ? LIMIT 1"), [session_key], |r| r.get::<_, Option<String>>(0))
                    .optional()
            };
            Ok(match found("id")? {
                Some(row) => Some(row),
                None => found("session_key")?,
            })
        });
        matches!(adopted, Some(Some(at)) if at.as_deref().is_none_or(str::is_empty))
    }

    fn is_dispatched(&self, session_key: &str) -> bool {
        if session_key.is_empty() {
            return false;
        }
        self.row(|db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM topics t JOIN tasks k ON k.assigned_topic_id = t.id WHERE t.session_key = ?1)
                     OR EXISTS(SELECT 1 FROM topics t JOIN task_attempts a ON a.topic_id = t.id JOIN tasks k ON k.id = a.task_id WHERE t.session_key = ?1)",
                [session_key],
                |r| r.get::<_, bool>(0),
            )
        })
        .unwrap_or(false)
    }

    fn is_agent_cwd(&self, cwd: &str) -> bool {
        let with_slash = if cwd.ends_with('/') { cwd.to_string() } else { format!("{cwd}/") };
        let dispatcher = self.ctx.home.join(".topics").join("worktrees");
        with_slash.starts_with(&format!("{}/", dispatcher.to_string_lossy())) || with_slash.contains("/.claude/worktrees/")
    }

    /// `demoteAgentCli` with `lowerPriority`: an agent's CLI gives way to the person's work.
    pub fn demote_agent_cli(&self, session_key: &str, workspace: &str, pid: u32) {
        if pid == 0 || !(self.is_dispatched(session_key) || self.is_agent_cwd(workspace)) {
            return;
        }
        if cfg!(windows) {
            use topics_server_shared::server::low_priority;
            return low_priority::lower_priority(i64::from(pid), low_priority::platform(), low_priority::knobs());
        }
        let run = |bin: &str, args: &[&str]| {
            if !Path::new(bin).exists() {
                return;
            }
            let spawned = std::process::Command::new(bin).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
            if let Ok(mut child) = spawned {
                std::thread::spawn(move || child.wait());
            }
        };
        let pid = pid.to_string();
        let renice = if Path::new("/usr/bin/renice").exists() { "/usr/bin/renice" } else { "/bin/renice" };
        run(renice, &["-n", "15", "-p", &pid]);
        if cfg!(target_os = "macos") {
            run("/usr/sbin/taskpolicy", &["-c", "utility", "-p", &pid]);
        }
    }

    /// `applyJobQuota`: the cores a dispatched chat may use. `None`: not one.
    pub fn apply_job_quota(&self, session_key: &str, env: &mut Vec<(String, String)>) -> Option<u32> {
        let Some(quota) = (self.quota)() else {
            if self.is_dispatched(session_key) {
                eprintln!("[providers] not wired: metering JobQuota ({session_key} runs without a core quota)");
            }
            return None;
        };
        let path = filled_env("PATH").unwrap_or_default();
        let jobs = self.row(|db| Ok(quota.apply(db, session_key, env, &path)))??;
        Some(jobs as u32)
    }

    /// `topicsMcpBridgeSpec`: the session's token on disk, the launch line.
    pub fn bridge_spec(&self, session_key: &str, profile: Option<&str>) -> Result<McpBridge, String> {
        let home = &self.ctx.topics_home;
        topics_server_metering::machine::session_token::issue_session_token_file(home, session_key).map_err(|e| e.to_string())?;
        let mut flags = vec![
            format!("--base-url={}", topics_server_claude_code::turn::session::topics_app_base_url(&self.ctx.root)),
            format!("--session-key={session_key}"),
        ];
        if let Some(profile) = profile.filter(|p| !p.is_empty()) {
            flags.push(format!("--profile={profile}"));
        }
        flags.push(format!("--topics-home={}", home.to_string_lossy()));
        // The bridge of a checkout is a script Bun runs; without either there is none.
        let bun = topics_server_agents_around::machine::cli_bin::which("bun", &env).ok_or("no bun on PATH to run the bridge script")?;
        let (command, args) = topics_server_mcp::topics_mcp_bridge_launch(&flags, &self.ctx.root.join("server").join("lib"), &bun, |p| p.exists());
        if args.first().map(String::as_str) != Some("run") {
            return Err("not wired: the server binary cannot be the MCP bridge".into());
        }
        Ok(McpBridge { command, args })
    }

    fn effort_setting(raw: Option<&str>) -> String {
        raw.unwrap_or("").trim().to_lowercase()
    }

    pub fn codex_effort(&self, topic: Option<&str>) -> Option<String> {
        let valid = |v: &str| CODEX_EFFORTS.contains(&v);
        let per_topic = Self::effort_setting(topic);
        if valid(&per_topic) || EFFORT_TIERS.contains(&per_topic.as_str()) {
            return Some(per_topic);
        }
        let setting = Self::effort_setting(settings::settings(&self.ctx.db).codex_reasoning_effort.as_deref());
        if valid(&setting) {
            return Some(setting);
        }
        let over = Self::effort_setting(env("TOPICS_CODEX_REASONING_EFFORT").as_deref());
        if over == "off" || over == "default" {
            return None;
        }
        let mut candidate = over;
        if candidate.is_empty() {
            candidate = Self::effort_setting(env("CODEX_REASONING_EFFORT").as_deref());
        }
        if candidate.is_empty() {
            candidate = config_effort(&self.ctx.home.join(".codex").join("config.toml")).unwrap_or_else(|| "xhigh".into());
        }
        valid(&candidate).then_some(candidate)
    }

    pub fn muse_effort(&self, topic: Option<&str>) -> Option<String> {
        let valid = |v: &str| MUSE_EFFORTS.contains(&v);
        let per_topic = Self::effort_setting(topic);
        if valid(&per_topic) || EFFORT_TIERS.contains(&per_topic.as_str()) {
            return Some(per_topic);
        }
        let over = Self::effort_setting(env("TOPICS_MUSE_REASONING_EFFORT").as_deref());
        if over == "off" || over == "default" {
            return None;
        }
        let candidate = if over.is_empty() { "high".to_string() } else { over };
        valid(&candidate).then_some(candidate)
    }

    pub fn preamble(&self, session_key: &str, history: &[ChatMessage]) -> String {
        crate::openai::handoff::fresh_session_preamble(self.ctx.plugs.as_ref(), session_key, history)
    }
}

/// The root-level `model_reasoning_effort` of the Codex config.
fn config_effort(path: &Path) -> Option<String> {
    static LINE: std::sync::LazyLock<Option<regex::Regex>> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"^model_reasoning_effort\s*=\s*"?([A-Za-z]+)"?"#).ok());
    let text = String::from_utf8_lossy(&std::fs::read(path).ok()?).into_owned();
    for line in text.split('\n').map(str::trim) {
        if line.starts_with('[') {
            break;
        }
        if let Some(found) = LINE.as_ref().and_then(|r| r.captures(line)) {
            return Some(found[1].to_lowercase());
        }
    }
    None
}

/// Days since 1970-01-01 of a civil date; an overflowing day rolls on.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

struct Deadline {
    activity: Activity,
    task: tokio::task::JoinHandle<()>,
}

impl CodexTurnDeadline for Deadline {
    fn note_activity(&self) {
        self.activity.note();
    }
}

impl Drop for Deadline {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[async_trait]
impl CodexHost for Server {
    fn env(&self, key: &str) -> Option<String> {
        env(key)
    }

    fn resolve_bin(&self, spec: &BinSpec) -> Option<String> {
        if spec.agent_id == "codex" {
            return self.bins.codex();
        }
        eprintln!("[providers] no resolver for the {} CLI", spec.agent_id);
        None
    }

    async fn probe_binary(&self, path: &str) -> BinaryProbe {
        probe(path).await
    }

    fn egress_env(&self) -> Vec<(String, String)> {
        let inherited = std::env::vars().collect();
        shared_egress_proxy_env(&inherited).into_iter().map(|(k, v)| (k.to_string(), v)).collect()
    }

    fn is_global_orchestrator(&self, session_key: &str) -> bool {
        self.row(|db| Ok(is_global_orchestrator_session(db, session_key))).unwrap_or(false)
    }

    fn is_eligible_global_orchestrator(&self, session_key: &str) -> bool {
        self.row(|db| Ok(is_eligible_global_orchestrator_session(db, session_key))).unwrap_or(false)
    }

    fn mcp_bridge(&self, session_key: &str, profile: Option<&str>) -> Option<McpBridge> {
        self.bridge_spec(session_key, profile).map_err(|e| eprintln!("[providers] no Topics MCP bridge for {session_key}: {e}")).ok()
    }

    fn topic_workspace(&self, session_key: &str) -> Option<String> {
        Server::topic_workspace(self, session_key)
    }

    fn reasoning_effort(&self, topic_override: Option<&str>) -> Option<String> {
        self.codex_effort(topic_override)
    }

    fn apply_job_quota(&self, session_key: &str, env: &mut Vec<(String, String)>) -> Option<u32> {
        Server::apply_job_quota(self, session_key, env)
    }

    fn demote_agent_cli(&self, session_key: &str, workspace: &str, pid: u32) {
        Server::demote_agent_cli(self, session_key, workspace, pid)
    }

    fn arm_turn_timeout(&self, session_key: &str, on_expired: Box<dyn FnOnce() + Send>) -> Box<dyn CodexTurnDeadline> {
        let activity = Activity::now();
        let waited = silent(self.ctx.plugs.clone(), session_key.to_string(), activity.clone(), TURN_TIMEOUT);
        let task = tokio::spawn(async move {
            waited.await;
            on_expired();
        });
        Box::new(Deadline { activity, task })
    }

    fn is_spawned_child_session(&self, session_key: &str) -> bool {
        self.is_spawned_child(session_key)
    }

    fn detect_user_input(&self, name: &str, input: Option<&Map<String, Value>>) -> Option<UserInputSchema> {
        let input = input.map_or(Value::Null, |m| Value::Object(m.clone()));
        crate::openai::ask_user::detect_user_input_request(name, &input, &Approve)
    }

    fn fresh_session_preamble(&self, session_key: &str, history: &[ChatMessage]) -> String {
        self.preamble(session_key, history)
    }

    fn context_tokens(&self, usage: &ProviderUsage) -> f64 {
        serde_json::to_value(usage).map(|u| topics_server_metering::money::context::context_tokens_from_usage(&u)).unwrap_or(0.0)
    }

    fn fork_origin(&self, session_key: &str) -> Option<ForkOrigin> {
        let origin = self.row(|db| chat_fork_store::read_fork_origin(db, session_key))??;
        Some(ForkOrigin { runtime: origin.runtime, parent_ref: origin.parent_ref, parent_at: origin.parent_at })
    }

    async fn consume_fork(&self, session_key: &str) {
        let key = session_key.to_string();
        if let Err(error) = self.ctx.db.write(move |db| chat_fork_store::consume_fork(db, &key)).await {
            eprintln!("[providers] the fork of this chat could not be consumed: {error}");
        }
    }

    fn local_wall_to_ms(&self, year: i64, month: u32, day: u32, hour: u32, minute: u32) -> Option<i64> {
        if !(1..=12).contains(&month) || !(-9999..=9999).contains(&year) {
            return None;
        }
        let wall = (days_from_civil(year, month.into(), day.into()) * 1440 + i64::from(hour) * 60 + i64::from(minute)) * 60_000;
        Some(topics_server_prefs::zone::wall_to_ms(wall, topics_server_prefs::zone::device(None)))
    }

    fn provider_hold(&self, now_ms: i64, key: &str) -> Option<ProviderHold> {
        let (window, since_ms) = self.ctx.plugs.holds()?.hold(now_ms, key)?;
        Some(ProviderHold { window, since_ms })
    }

    fn clear_provider_hold(&self, key: &str) {
        if let Some(holds) = self.ctx.plugs.holds() {
            holds.clear(key);
        }
    }

    fn quota_readings(&self) -> Option<Vec<QuotaReading>> {
        let found = topics_server_machine::quota::read_quota_readings(&topics_server_machine::Env::from_process())?;
        let sample = |v: &Value| Some(QuotaSample { pct: v["pct"].as_f64()?, t: v["t"].as_f64()? });
        let rows = found.as_array()?;
        Some(rows.iter().map(|r| QuotaReading { provider: r["provider"].as_str().unwrap_or("").to_string(), week: sample(&r["week"]), five_h: sample(&r["fiveH"]) }).collect())
    }

    fn owning_project(&self, cwd: &str, candidates: &[String]) -> Option<String> {
        topics_server_claude_code::session::external::resolve_owning_project(cwd, candidates)
    }

    fn scan_title(&self, path: &str, _scan: &(dyn Fn(&mut TitleState, &[&str]) + Sync)) -> Option<TitleState> {
        // The one caller folds with `title::scan_lines`, as the scanner does.
        self.titles.lock().unwrap_or_else(|p| p.into_inner()).scan(&PathBuf::from(path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wall_clock_date_counts_from_the_epoch() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(days_from_civil(2026, 3, 1) - days_from_civil(2026, 2, 28), 1);
        assert_eq!(days_from_civil(2026, 2, 29), days_from_civil(2026, 3, 1));
    }

    #[test]
    fn a_version_is_read_off_the_first_line() {
        assert_eq!(parse_version("\u{1b}[1mcodex-cli 0.42.1\u{1b}[0m\nmore").as_deref(), Some("0.42.1"));
        assert_eq!(parse_version("2.1.220-contract-stub").as_deref(), Some("2.1.220-contract"));
        assert_eq!(parse_version(""), None);
    }
}
