//! `server/context/assemble.ts`: the canonical envelope of a topic.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime};

use topics_server_core::rusqlite::{self, Connection};

use crate::api::*;
use crate::jsx;
use crate::ports::{ContextPorts, TopicView};

const BUDGET_WARN_PERCENT: u64 = 80;
const LARGE_SOURCE_TOKENS: u64 = 10_000;
const PROJECT_TEMPLATE_FILES: [&str; 4] = ["CLAUDE.md", "README.md", ".cursorrules", "AGENTS.md"];
const CONTEXT_SKIPPED_TEMPLATES: [&str; 1] = ["README.md"];
const CHAT_CONTEXT_PREFIX: &str = "[Chat messages since your last reply";
const FS_SNAPSHOT_TTL_MS: u128 = 10_000;
pub const MEMORY_INDEX_MAX_LINES: usize = 200;
pub const MEMORY_INDEX_MAX_BYTES: usize = 25_000;
pub const REPLY_SHAPE_LINE: &str =
    "Answer concisely. The first sentence is the answer, or how it went. What the person has to do or decide goes on its own line, in words that make sense without the rest of the chat; when nothing is up to them, add no duty. Use plain words: internal ids, file names and jargon only if they ask. Keep warnings, exact figures and what you did not verify; add nothing you do not know.";

/// `Math.round(text.length / 4)`.
pub fn estimate_tokens(text: &str) -> u64 {
    (jsx::len(text) as u64 + 2) / 4
}

/// `existsSync` then `readFileSync(path, "utf-8")`, `None` on any failure.
fn read_safe(path: impl AsRef<Path>) -> Option<String> {
    std::fs::read(path).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// `path.join` of Node (POSIX): joined, then normalised, a trailing slash kept.
fn join(base: &str, parts: &[&str]) -> String {
    if cfg!(windows) {
        let mut path = PathBuf::from(base);
        path.extend(parts);
        return path.to_string_lossy().into_owned();
    }
    let joined = std::iter::once(base).chain(parts.iter().copied()).filter(|p| !p.is_empty()).collect::<Vec<_>>().join("/");
    let absolute = joined.starts_with('/');
    let trailing = joined.ends_with('/');
    let mut out: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => match out.last() {
                Some(&last) if last != ".." => {
                    out.pop();
                }
                _ if absolute => {}
                _ => out.push(".."),
            },
            other => out.push(other),
        }
    }
    let mut path = out.join("/");
    if path.is_empty() && !absolute {
        path.push('.');
    }
    if trailing && !path.is_empty() {
        path.push('/');
    }
    if absolute {
        path.insert(0, '/');
    }
    path
}

/// `path.split("/").pop() || path`.
fn base_name(path: &str) -> &str {
    path.rsplit('/').next().filter(|name| !name.is_empty()).unwrap_or(path)
}

#[derive(Clone)]
struct TemplateFile {
    name: &'static str,
    display_name: String,
    path: String,
    content: String,
}

struct TemplateSnapshot {
    at: Instant,
    listing: String,
    files: Vec<TemplateFile>,
}

fn snapshot_cache() -> &'static Mutex<HashMap<String, Arc<TemplateSnapshot>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<TemplateSnapshot>>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn template_snapshot(project_dir: &str) -> Arc<TemplateSnapshot> {
    let now = Instant::now();
    let cached = std::env::var("NODE_ENV").map(|v| v != "test").unwrap_or(true);
    let mut cache = snapshot_cache().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(hit) = cache.get(project_dir) {
        if cached && now.duration_since(hit.at).as_millis() < FS_SNAPSHOT_TTL_MS {
            return hit.clone();
        }
    }
    // The listing stays empty when the folder cannot be read.
    let listing = std::fs::read_dir(project_dir)
        .map(|entries| {
            // By name: the disk's own order differs from one machine to the next.
            let mut entries: Vec<_> = entries.map_while(Result::ok).collect();
            entries.sort_by_key(|entry| entry.file_name());
            entries
                .into_iter()
                .take(30)
                .map(|entry| {
                    let slash = if entry.file_type().is_ok_and(|kind| kind.is_dir()) { "/" } else { "" };
                    format!("{}{slash}", entry.file_name().to_string_lossy())
                })
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    let mut files = Vec::new();
    for name in PROJECT_TEMPLATE_FILES {
        let mut path = join(project_dir, &[name]);
        let mut display_name = name.to_string();
        if !Path::new(&path).exists() && name == "CLAUDE.md" {
            let alt = join(project_dir, &[".claude", "CLAUDE.md"]);
            if Path::new(&alt).exists() {
                path = alt;
                display_name = ".claude/CLAUDE.md".into();
            }
        }
        let Some(content) = read_safe(&path) else { continue };
        files.push(TemplateFile { name, display_name, path, content });
    }
    let snapshot = Arc::new(TemplateSnapshot { at: now, listing, files });
    if cache.len() > 100 {
        cache.clear();
    }
    cache.insert(project_dir.to_string(), snapshot.clone());
    snapshot
}

struct Blocks<'a> {
    list: Vec<SystemBlock>,
    disabled: &'a [String],
}

impl Blocks<'_> {
    fn enabled(&self, id: &str) -> bool {
        !self.disabled.iter().any(|d| d == id)
    }

    /// A block with the usual flags: enabled, budgeted, read-only, ours.
    fn push(&mut self, id: impl Into<String>, label: impl Into<String>, category: SystemBlockCategory, content: impl Into<String>) -> &mut SystemBlock {
        let content = content.into();
        self.list.push(SystemBlock {
            id: id.into(),
            label: label.into(),
            category,
            tokens: estimate_tokens(&content),
            content,
            enabled: true,
            count_in_budget: true,
            source_uri: None,
            editable: false,
            injected_by_topics_app: true,
            adapter_hints: None,
        });
        let last = self.list.len() - 1;
        &mut self.list[last]
    }

    /// The same, switched off by the topic's `disabledContextSources`.
    fn push_toggled(&mut self, id: &str, label: impl Into<String>, category: SystemBlockCategory, content: impl Into<String>) -> &mut SystemBlock {
        let enabled = self.enabled(id);
        let block = self.push(id, label, category, content);
        block.enabled = enabled;
        block
    }
}

fn non_empty(text: &Option<String>) -> Option<&str> {
    text.as_deref().filter(|t| !t.is_empty())
}

fn push_project_template(blocks: &mut Blocks, topic: &TopicView, ports: &dyn ContextPorts, lean: bool) {
    let Some(project_dir) = ports.resolve_topic_cwd(topic).filter(|dir| !dir.is_empty() && Path::new(dir).exists()) else { return };
    let project_path = non_empty(&topic.project_path);
    let project_name = {
        let last = project_path.unwrap_or(&project_dir).rsplit('/').next().unwrap_or_default();
        if !last.is_empty() {
            last.to_string()
        } else {
            project_path.unwrap_or(&project_dir).to_string()
        }
    };
    let worktree_bound = non_empty(&topic.worktree_id).is_some() && Some(project_dir.as_str()) != topic.project_path.as_deref();
    let mut awareness = if worktree_bound {
        format!("You are working in the project \"{project_name}\" inside an ISOLATED git worktree at {project_dir}. Do all your work in that directory — never in the project's main checkout.")
    } else {
        format!("You are working in the project \"{project_name}\" at {project_dir}.")
    };
    let graph = join(project_path.unwrap_or(&project_dir), &["graphify-out", "graph.json"]);
    if Path::new(&graph).exists() {
        let mut age_note = String::new();
        if let Ok(modified) = std::fs::metadata(&graph).and_then(|m| m.modified()) {
            let age_ms = match SystemTime::now().duration_since(modified) {
                Ok(age) => age.as_secs_f64() * 1000.0,
                Err(ahead) => -(ahead.duration().as_secs_f64() * 1000.0),
            };
            let age_days = (age_ms / 86_400_000.0).floor() as i64;
            if age_days > 2 {
                age_note = format!(" The graph was last rebuilt {age_days}d ago: STALE (>2 days), it may miss recent changes, so verify any hit against the live source before trusting it.");
            }
        }
        awareness.push_str(&format!(
            "\n\nCode graph available for this project: prefer `graphify query/explain/path` (graph at {graph}) over broad Grep/Read exploration when locating code — e.g. `graphify query 'who calls streamEditResponse' --graph {graph}`.{age_note}"
        ));
    }
    let snapshot = (!lean).then(|| template_snapshot(&project_dir));
    let listing = snapshot.as_ref().map(|s| s.listing.clone()).filter(|l| !l.is_empty());
    let block = blocks.push("template:project-awareness", format!("Project: {project_name}"), SystemBlockCategory::Template, awareness);
    block.source_uri = Some(project_dir.clone());
    block.adapter_hints = listing.map(|project_listing| AdapterHints { project_listing });
    let Some(snapshot) = snapshot else { return };
    for file in snapshot.files.iter().filter(|f| !CONTEXT_SKIPPED_TEMPLATES.contains(&f.name)) {
        let id = format!("template:{}", file.name);
        blocks.push_toggled(&id, file.display_name.clone(), SystemBlockCategory::Template, file.content.clone()).source_uri = Some(file.path.clone());
    }
}

/// The path as the user writes it: `~/.agents/AGENTS.md`.
fn tilde_path(path: &str, home: &str) -> String {
    if path == home {
        return "~".into();
    }
    match path.strip_prefix(home).filter(|rest| rest.starts_with('/')) {
        Some(rest) => format!("~{rest}"),
        None => path.to_string(),
    }
}

/// The memory index up to the limit, cut at a line end, with a note naming the file.
pub fn cap_memory_index(content: &str, path: &str) -> String {
    let lines: Vec<&str> = content.split('\n').collect();
    let mut kept = 0;
    let mut bytes = 0;
    for line in &lines {
        let next = bytes + line.len() + 1;
        if kept >= MEMORY_INDEX_MAX_LINES || next > MEMORY_INDEX_MAX_BYTES {
            break;
        }
        kept += 1;
        bytes = next;
    }
    if kept == lines.len() {
        return content.to_string();
    }
    format!(
        "{}\n\n[Memory index cut here: the first {kept} of {} lines. The whole file is {path}; read or grep it when the task touches something earlier sessions may have learned.]",
        lines[..kept].join("\n"),
        lines.len()
    )
}

pub fn browser_instruction_content(evidence_dir: &str) -> String {
    include_str!("browser_instruction.txt").replace("{evidence_dir}", evidence_dir)
}

pub fn project_markers_content() -> &'static str {
    include_str!("project_markers.txt")
}

pub fn plan_mode_content() -> &'static str {
    include_str!("plan_mode.txt")
}

pub fn topic_switch_content(topic: &TopicView) -> String {
    let project = non_empty(&topic.project_path).map(|p| format!(" (project: {})", p.rsplit('/').next().unwrap_or_default())).unwrap_or_default();
    let current = format!("You are currently in topic: \"{}\"{project}.\n\n", topic.name);
    let switch = "If the user's message CLEARLY belongs to a different existing topic (not just a casual reference), use the `switch_topic` tool: switch_topic({ topic_id: \"<the topic's name or id>\" }). Topics finds it by name; if several match it answers with their ids.\n";
    format!(
        "{current}You have access to multiple conversation topics. {switch}{}",
        include_str!("topic_switch_rules.txt")
    )
}

fn push_memory_blocks(blocks: &mut Blocks, topic: &TopicView, ports: &dyn ContextPorts) {
    let path = join(&ports.topic_memory_dir(), &[&format!("{}.md", topic.id)]);
    let content = read_safe(&path).unwrap_or_default();
    if !jsx::trim(&content).is_empty() {
        let block = blocks.push_toggled("memory:topic", "Topic Memory", SystemBlockCategory::Memory, content);
        block.source_uri = Some(path);
        block.editable = true;
    }
}

fn push_blocks(
    blocks: &mut Blocks,
    db: &Connection,
    ports: &dyn ContextPorts,
    args: &AssembleArgs,
    topic: &TopicView,
    registered: bool,
    global: bool,
) -> rusqlite::Result<()> {
    use SystemBlockCategory::{File, Pinned, Prompt, Synthetic, Template};
    let ordinary = !registered;
    let lean = args.lean_context;
    // A chat limited to a list of tools (CHAT-FORK-08) gets what belongs to the
    // chat itself and nothing of the person who owns the installation: no rules,
    // skills, memory nor files of the project, and no instructions for tools it
    // does not have.
    let limited = ports.is_limited_chat(&args.session_key);

    if ordinary || global {
        if let Some(prompt) = non_empty(&topic.system_prompt) {
            // The coordinator's prompt cannot be switched off by a stored preference.
            let enabled = global || blocks.enabled("prompt:system");
            let block = blocks.push("prompt:system", "System Prompt", Prompt, prompt);
            block.enabled = enabled;
            block.editable = true;
        }
    }
    if global {
        if let Some(content) = crate::agents::global_board_snapshot(db).filter(|c| !c.is_empty()) {
            // Bun pushes it here, before the goal; composition orders it by id.
            blocks.push("synthetic:global-board-snapshot", "Global board snapshot", Synthetic, content);
        }
    }
    if ordinary || global {
        match ports.active_goal_context(&topic.id) {
            Ok(Some(content)) if !content.is_empty() => {
                blocks.push("synthetic:goal", "Obiettivo", Synthetic, content);
            }
            Ok(_) => {}
            Err(error) => eprintln!("[assemble] goal block skipped: {error}"),
        }
        match ports.open_questions_context(&topic.id) {
            Ok(Some(content)) if !content.is_empty() => {
                blocks.push("synthetic:open-questions", "Open questions", Synthetic, content);
            }
            Ok(_) => {}
            Err(error) => eprintln!("[assemble] open questions block skipped: {error}"),
        }
    }
    if ordinary && !lean && !limited && topic.mcp_policy.as_deref() != Some("bridge-only") {
        // A failing query says nothing: the tools would fail anyway.
        if let Ok(None) = ports.active_goal_context(&topic.id) {
            blocks.push("synthetic:goal-hint", "Obiettivo: come dichiararlo", Synthetic, ports.goal_tools_hint());
        }
    }
    if !lean && !limited && (ordinary || global) {
        if let Some(rules) = ports.user_rules().filter(|r| !jsx::trim(&r.content).is_empty()) {
            let label = tilde_path(&rules.path, &ports.home_dir());
            blocks.push_toggled("user:CLAUDE.md", label, Template, rules.content).source_uri = Some(rules.path);
        }
        let skills = ports.skills_block();
        if !skills.is_empty() {
            blocks.push_toggled("synthetic:skills", "Skill disponibili", Synthetic, skills).source_uri = ports.first_skill_dir();
        }
    }
    if !lean && !limited && ordinary {
        let cwd = ports.native_working_dir(ports.resolve_topic_cwd(topic).as_deref());
        if let Some(index) = ports.claude_memory_index(&cwd) {
            let content = cap_memory_index(&index.content, &index.path);
            let label = tilde_path(&index.path, &ports.home_dir());
            blocks.push_toggled("user:MEMORY.md", label, SystemBlockCategory::Memory, content).source_uri = Some(index.path);
        }
    }
    if lean && ordinary {
        push_project_template(blocks, topic, ports, true);
    } else if !lean && ordinary {
        for path in &topic.context_files {
            let Some(content) = read_safe(path) else { continue };
            blocks.push_toggled(&format!("file:{path}"), base_name(path), File, content).source_uri = Some(path.clone());
        }
        push_project_template(blocks, topic, ports, limited);
        if !limited {
            blocks.push("synthetic:browser-instruction", "Browser tool instructions", Synthetic, browser_instruction_content(&ports.evidence_folder(&topic.id, &topic.session_key)));
            blocks.push("synthetic:project-markers", "Project create/open markers", Synthetic, project_markers_content());
            blocks.push_toggled("synthetic:topic-switch-directory", "Topic switching", Synthetic, topic_switch_content(topic));
        }
        blocks.push("synthetic:output-language", "Output language", Synthetic, ports.language_directive());
        blocks.push("synthetic:reply-shape", "Reply shape", Synthetic, REPLY_SHAPE_LINE);
        if !limited {
            push_memory_blocks(blocks, topic, ports);
        }
        if !topic.pinned_messages.is_empty() {
            // The same messages the history is built on: a truncated branch stays truncated.
            let loaded;
            let messages = match &args.history_override {
                Some(messages) => messages,
                None => {
                    loaded = crate::thread::load_history(db, &topic.session_key)?;
                    &loaded
                }
            };
            let pinned: Vec<String> = messages
                .iter()
                .filter(|m| topic.pinned_messages.contains(&m.id))
                .map(|m| format!("[{}]: {}", m.role, m.content))
                .collect();
            if !pinned.is_empty() {
                let label = format!("Pinned Messages ({})", pinned.len());
                blocks.push_toggled("pinned:messages", label, Pinned, pinned.join("\n\n"));
            }
        }
        if args.plan_mode {
            blocks.push("synthetic:plan-mode", "Plan Mode", Synthetic, plan_mode_content());
        }
    }
    Ok(())
}

struct History {
    history: Vec<ProviderChatMessage>,
    entries: Vec<HistoryEntryDiagnostic>,
    dropped: u64,
}

fn build_history(stored: &[HistoryMessage], args: &AssembleArgs) -> History {
    let last_user = (!args.include_last_user_in_history).then(|| stored.iter().rposition(|m| m.role == "user" && !m.partial)).flatten();
    let mut entries = Vec::with_capacity(stored.len());
    let mut contents = Vec::with_capacity(stored.len());
    for (i, message) in stored.iter().enumerate() {
        let stripped = jsx::trim(&message.content);
        let reason = if message.partial {
            Some(HistoryExcludeReason::Partial)
        } else if message.content.starts_with(CHAT_CONTEXT_PREFIX) {
            Some(HistoryExcludeReason::ContextMessage)
        } else if stripped.is_empty() {
            Some(HistoryExcludeReason::EmptyAfterStrip)
        } else if Some(i) == last_user || args.also_in_user_message.contains(&message.id) {
            Some(HistoryExcludeReason::DuplicateLastUser)
        } else {
            None
        };
        entries.push(HistoryEntryDiagnostic {
            stored_message_id: message.id.clone(),
            role: if message.role == "assistant" { "assistant" } else { "user" }.into(),
            stripped_markers: Vec::new(),
            bytes_dropped: 0,
            excluded: reason.is_some(),
            exclude_reason: reason,
        });
        contents.push(stripped);
    }
    let survivors = entries.iter().filter(|e| !e.excluded).count();
    let dropped = survivors.saturating_sub(args.history_limit);
    for entry in entries.iter_mut().filter(|e| !e.excluded).take(dropped) {
        entry.excluded = true;
        entry.exclude_reason = Some(HistoryExcludeReason::Limit);
    }
    let history = entries
        .iter()
        .zip(contents)
        .filter(|(entry, _)| !entry.excluded)
        .map(|(entry, content)| ProviderChatMessage { role: entry.role.clone(), content: content.to_string() })
        .collect();
    History { history, entries, dropped: dropped as u64 }
}

fn user_message(args: &AssembleArgs, stored: &[HistoryMessage]) -> UserMessage {
    if let Some(given) = &args.user_message_override {
        return given.clone();
    }
    stored
        .iter()
        .rev()
        .find(|m| m.role == "user" && !m.partial && !jsx::trim(&m.content).is_empty())
        .map(|m| UserMessage { content: m.content.clone(), message_id: Some(m.id.clone()) })
        .unwrap_or(UserMessage { content: String::new(), message_id: None })
}

/// `Math.round((total / limit) * 100)`.
fn percent(total: u64, limit: u64) -> u64 {
    jsx::round(total as f64 / limit as f64 * 100.0) as u64
}

/// `assembleTopicContext`.
pub fn assemble_topic_context(db: &Connection, ports: &dyn ContextPorts, args: &AssembleArgs) -> rusqlite::Result<ContextEnvelope> {
    let topic = ports.topic_by_session_key(&args.session_key);
    let registered = ports.is_global_orchestrator(&args.session_key);
    let global = ports.is_eligible_global_orchestrator(&args.session_key);
    let ordinary = !registered;
    let disabled: &[String] = args
        .disabled_sources
        .as_deref()
        .or(topic.as_ref().map(|t| t.disabled_context_sources.as_slice()))
        .unwrap_or_default();
    let mut blocks = Blocks { list: Vec::new(), disabled };
    if let Some(topic) = &topic {
        push_blocks(&mut blocks, db, ports, args, topic, registered, global)?;
    }
    let system_blocks = blocks.list;

    let loaded;
    let stored: &[HistoryMessage] = match &args.history_override {
        Some(messages) => messages,
        None => {
            loaded = crate::thread::load_history(db, &args.session_key)?;
            &loaded
        }
    };
    let History { history, entries, dropped } = build_history(stored, args);

    let total_tokens = system_blocks.iter().filter(|b| b.enabled && b.count_in_budget).map(|b| b.tokens).sum();
    let model = topic.as_ref().and_then(|t| t.model.as_deref());
    let budget_limit = crate::agents::context_window_for(model, ports.declared_window(model));
    let budget_percent = percent(total_tokens, budget_limit);
    let mut warnings = Vec::new();
    if budget_percent > BUDGET_WARN_PERCENT {
        warnings.push(ContextWarning {
            kind: "budget".into(),
            detail: format!("Context usage is at {budget_percent}% of budget ({total_tokens} / {budget_limit} tokens)"),
        });
    }
    for block in system_blocks.iter().filter(|b| b.enabled && b.tokens > LARGE_SOURCE_TOKENS) {
        warnings.push(ContextWarning { kind: "large-source".into(), detail: format!("\"{}\" is very large ({} tokens)", block.label, block.tokens) });
    }

    let total_stored_messages = stored.len() as u64;
    let session_meta = match &topic {
        Some(topic) => SessionMeta::Topic {
            topic_name: topic.name.clone(),
            model_name: topic.model.clone(),
            project_path: topic.project_path.clone().filter(|_| ordinary),
            working_dir: if ordinary { ports.resolve_topic_cwd(topic) } else { None },
            worktree_id: topic.worktree_id.clone().filter(|_| ordinary),
            total_stored_messages,
            plan_mode: args.plan_mode,
            fast_mode: args.fast_mode,
        },
        None => SessionMeta::NoTopic { plan_mode: args.plan_mode, fast_mode: args.fast_mode, total_stored_messages },
    };

    Ok(ContextEnvelope {
        topic_id: topic.as_ref().map(|t| t.id.clone()).unwrap_or_default(),
        session_key: args.session_key.clone(),
        provider_name: args.provider_name.clone(),
        provider_strategy: args.provider_strategy,
        session_meta: Some(session_meta),
        system_blocks,
        history,
        user_message: user_message(args, stored),
        lean: args.lean_context.then_some(true),
        diagnostics: ContextDiagnostics {
            total_tokens,
            budget_limit,
            budget_percent,
            dropped_history_turns: dropped,
            history_entries: entries,
            warnings,
            assembled_at: jsx::now_ms(),
            fast_mode: Some(args.fast_mode),
        },
    })
}
