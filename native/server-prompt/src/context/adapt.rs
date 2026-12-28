//! `server/context/adapt.ts`: an envelope shaped for one provider.

use super::assemble::estimate_tokens;
use super::inline_sent::{hash_slot, is_shared_slot};
use crate::api::*;
use crate::jsx;

#[derive(Debug, Clone, PartialEq)]
pub struct SystemSlot {
    pub slot: &'static str,
    pub content: String,
}

/// Names for the retirement line, read by a model and not by a parser.
fn label(slot: &str) -> &str {
    match slot {
        "prompt" => "system prompt",
        "user-rules" => "user rules",
        "skills" => "skills",
        "user-memory" => "memory index",
        "project-files" => "project documents",
        "files" => "context files",
        "template" => "project files",
        "browser" => "browser instructions",
        "project-markers" => "project controls",
        "topic-switch" => "topic directory",
        "language" => "output language",
        "reply-shape" => "reply shape",
        "memory" => "memory",
        "pinned" => "pinned messages",
        "goal" => "goal",
        "open-questions" => "open questions",
        "plan-mode" => "plan mode",
        "global-board" => "global board snapshot",
        other => other,
    }
}

/// Current state, not a document: never deduplicated.
fn is_volatile(slot: &str) -> bool {
    matches!(slot, "plan-mode" | "global-board" | "open-questions")
}

/// Built-ins the CLI parses at the start of the message: they travel bare.
const CLI_BUILTINS: [&str; 36] = [
    "compact", "clear", "cost", "context", "status", "model", "config", "doctor", "help", "init", "login", "logout", "memory",
    "resume", "review", "vim", "release-notes", "bug", "exit", "quit", "privacy-settings", "terminal-setup", "upgrade", "mcp",
    "agents", "hooks", "permissions", "usage", "export", "rewind", "sandbox", "statusline", "output-style", "add-dir", "ide",
    "security-review",
];

fn first_token(text: &str) -> &str {
    text.split(jsx::is_space).next().unwrap_or_default()
}

fn is_cli_builtin(content: &str) -> bool {
    let Some(rest) = jsx::trim_start(content).strip_prefix('/') else { return false };
    let first = first_token(rest);
    !first.is_empty() && !first.contains('/') && CLI_BUILTINS.contains(&first.to_lowercase().as_str())
}

/// The skill or custom command named by a message.
fn slash_invocation<'a>(content: &'a str, known: Option<&dyn Fn(&str) -> bool>) -> Option<&'a str> {
    let known = known?;
    let first = first_token(content.strip_prefix('/')?);
    let head = first.chars().next()?;
    let shaped = (head.is_ascii_alphanumeric() || head == '_') && first.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '-'));
    (shaped && known(first)).then_some(first)
}

/// Blocks only the native runtime (`topics`) receives.
fn is_native_only(id: &str) -> bool {
    matches!(id, "user:CLAUDE.md" | "synthetic:skills" | "user:MEMORY.md")
}

fn is_project_file(block: &SystemBlock) -> bool {
    block.category == SystemBlockCategory::Template && block.id != "template:project-awareness" && block.id != "user:CLAUDE.md"
}

/// `composeSystemSlots`: granular blocks to aggregated system messages.
pub fn compose_system_slots(blocks: &[SystemBlock]) -> Vec<SystemSlot> {
    let enabled: Vec<&SystemBlock> = blocks.iter().filter(|b| b.enabled && b.injected_by_topics_app).collect();
    let find = |id: &str| enabled.iter().copied().find(|b| b.id == id);
    let mut out: Vec<SystemSlot> = Vec::new();
    let mut push = |slot, content: String| out.push(SystemSlot { slot, content });

    if let Some(b) = find("prompt:system") {
        push("prompt", b.content.clone());
    }
    if let Some(b) = find("user:CLAUDE.md") {
        let source = if b.label.is_empty() { "~/.claude/CLAUDE.md" } else { &b.label };
        push("user-rules", format!("The user's global instructions, from {source}. They apply to every task and override defaults:\n\n{}", b.content));
    }
    if let Some(b) = find("synthetic:skills") {
        push("skills", b.content.clone());
    }
    if let Some(b) = find("user:MEMORY.md") {
        push("user-memory", format!("The user's memory index, from {}. Each line points to a card in that folder: read it with your file tools when the task touches it, before rebuilding from scratch:\n\n{}", b.label, b.content));
    }
    let files: Vec<String> = enabled.iter().filter(|b| b.category == SystemBlockCategory::File).map(|f| format!("--- File: {} ---\n{}", f.label, f.content)).collect();
    if !files.is_empty() {
        push("files", format!("Context files for this topic:\n\n{}", files.join("\n\n")));
    }
    if let Some(aware) = find("template:project-awareness") {
        let templates: Vec<String> = enabled.iter().filter(|b| is_project_file(b)).map(|t| format!("--- Project file: {} ---\n{}", t.label, t.content)).collect();
        let mut content = aware.content.clone();
        if !templates.is_empty() {
            content.push_str(&format!("\n\nProject context files:\n\n{}", templates.join("\n\n")));
        } else if let Some(hints) = aware.adapter_hints.as_ref().filter(|h| !h.project_listing.is_empty()) {
            content.push_str(&format!("\n\nProject root files: {}", hints.project_listing));
        }
        push("template", content);
    }
    for (id, slot) in [
        ("synthetic:browser-instruction", "browser"),
        ("synthetic:project-markers", "project-markers"),
        ("synthetic:topic-switch-directory", "topic-switch"),
        ("synthetic:output-language", "language"),
        ("synthetic:reply-shape", "reply-shape"),
    ] {
        if let Some(b) = find(id) {
            push(slot, b.content.clone());
        }
    }
    if let Some(b) = find("memory:topic") {
        push("memory", format!("\n\n## Memory\nThe following memories/notes have been saved for context:\n\n### Topic Memory\n{}", jsx::trim(&b.content)));
    }
    if let Some(b) = find("pinned:messages") {
        push("pinned", format!("Pinned messages from this conversation (important context):\n\n{}", b.content));
    }
    if let Some(b) = find("synthetic:goal").or_else(|| find("synthetic:goal-hint")) {
        push("goal", b.content.clone());
    }
    if let Some(b) = find("synthetic:open-questions") {
        push("open-questions", b.content.clone());
    }
    if let Some(b) = find("synthetic:plan-mode") {
        push("plan-mode", b.content.clone());
    }
    if let Some(b) = find("synthetic:global-board-snapshot") {
        push("global-board", b.content.clone());
    }
    out
}

fn system(content: &str) -> ProviderChatMessage {
    ProviderChatMessage { role: "system".into(), content: content.to_string() }
}

/// `composeSystemMessages`.
pub fn compose_system_messages(blocks: &[SystemBlock]) -> Vec<ProviderChatMessage> {
    compose_system_slots(blocks).iter().map(|s| system(&s.content)).collect()
}

fn emitted_blocks(envelope: &ContextEnvelope) -> usize {
    envelope.system_blocks.iter().filter(|b| b.enabled && b.injected_by_topics_app).count()
}

/// `adaptEnvelope`.
pub fn adapt_envelope(envelope: &ContextEnvelope, opts: &AdaptOptions) -> ProviderPayload {
    let native = envelope.provider_name == "topics";
    // The native runtime lists the folder with its own tools: no listing up front.
    let visible: Vec<SystemBlock> = envelope
        .system_blocks
        .iter()
        .filter(|b| native || !is_native_only(&b.id))
        .map(|b| {
            let mut block = b.clone();
            if native {
                block.adapter_hints = None;
            }
            block
        })
        .collect();
    let split = native && envelope.provider_strategy == ProviderContextStrategy::InlineSystem;
    let (shared, rest) = if split { split_stable(visible) } else { (Vec::new(), visible) };
    let mut slots = shared.clone();
    slots.extend(compose_system_slots(&rest));

    match envelope.provider_strategy {
        ProviderContextStrategy::HistoryAware => history_aware(envelope, &slots),
        ProviderContextStrategy::InlineSystem if !split => inline_system(envelope, &slots, opts, None),
        ProviderContextStrategy::InlineSystem => {
            // The system prompt keeps the copy this conversation started with.
            let pinned = opts.pinned_context;
            // A lean turn brings none of those documents: absent is not withdrawn.
            let lean = envelope.lean == Some(true);
            let mut payload = inline_system(envelope, &slots, opts, Some(Shared { in_system: pinned.is_none(), absent: lean }));
            if lean && pinned.is_none() {
                return payload;
            }
            let stable = pinned
                .map(str::to_string)
                .unwrap_or_else(|| shared.iter().map(|s| s.content.as_str()).collect::<Vec<_>>().join("\n\n---\n\n"));
            payload.adaptation_notes.push(format!("Stable context (~{} tokens) sent in the cached system prompt", estimate_tokens(&stable)));
            payload.stable_context = Some(stable);
            payload
        }
    }
}

/// Documents two chats of a project share go to the system prompt.
fn split_stable(blocks: Vec<SystemBlock>) -> (Vec<SystemSlot>, Vec<SystemBlock>) {
    let files: Vec<String> = blocks
        .iter()
        .filter(|b| b.enabled && b.injected_by_topics_app && is_project_file(b))
        .map(|f| format!("--- Project file: {} ---\n{}", f.label, f.content))
        .collect();
    let native_only: Vec<SystemBlock> = blocks.iter().filter(|b| is_native_only(&b.id)).cloned().collect();
    let mut shared = compose_system_slots(&native_only);
    if !files.is_empty() {
        shared.push(SystemSlot { slot: "project-files", content: format!("Project context files:\n\n{}", files.join("\n\n")) });
    }
    let rest = blocks.into_iter().filter(|b| !is_native_only(&b.id) && !is_project_file(b)).collect();
    (shared, rest)
}

fn history_aware(envelope: &ContextEnvelope, slots: &[SystemSlot]) -> ProviderPayload {
    let mut history: Vec<ProviderChatMessage> = slots.iter().map(|s| system(&s.content)).collect();
    history.extend(envelope.history.iter().cloned());
    let mut notes = vec![
        format!("{} aggregated system message(s) prepended to history (from {} enabled source block(s))", slots.len(), emitted_blocks(envelope)),
        format!("{} historic turn(s) included (after marker strip + limit)", envelope.history.len()),
    ];
    if envelope.diagnostics.dropped_history_turns > 0 {
        notes.push(format!("{} older turn(s) dropped due to history limit", envelope.diagnostics.dropped_history_turns));
    }
    ProviderPayload { user_content: envelope.user_message.content.clone(), history: Some(history), adaptation_notes: notes, ..Default::default() }
}

struct Shared {
    in_system: bool,
    absent: bool,
}

/// `Number.prototype.toLocaleString()` of an integer, English grouping.
fn grouped(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// The differential preamble: a slot leaves only when its content changed.
fn inline_system(envelope: &ContextEnvelope, slots: &[SystemSlot], opts: &AdaptOptions, shared: Option<Shared>) -> ProviderPayload {
    let message = &envelope.user_message.content;
    // The native engine has no slash parser.
    if envelope.provider_name != "topics" && is_cli_builtin(message) {
        return ProviderPayload {
            user_content: message.clone(),
            adaptation_notes: vec!["Slash command: sent verbatim, no <context> preamble (the CLI parses built-ins at the start of the message)".into()],
            ..Default::default()
        };
    }
    let already = opts.already_sent.unwrap_or_default();
    let sent = |slot: &str| already.iter().find(|s| s.slot == slot).map(|s| s.hash.as_str());

    let mut emitted: Vec<&SystemSlot> = Vec::new();
    let mut skipped: Vec<&str> = Vec::new();
    let mut inline: Vec<InlineSlot> = Vec::new();
    let mut saved = 0;
    for s in slots {
        let hash = hash_slot(&s.content);
        // The resulting state, not what was just emitted.
        inline.push(InlineSlot { slot: s.slot.into(), hash: hash.clone() });
        if shared.as_ref().is_some_and(|sh| sh.in_system) && is_shared_slot(s.slot) && sent(s.slot).is_none() {
            continue;
        }
        if !is_volatile(s.slot) && sent(s.slot) == Some(hash.as_str()) {
            skipped.push(s.slot);
            saved += estimate_tokens(&s.content);
            continue;
        }
        emitted.push(s);
    }
    let mut present: Vec<&str> = slots.iter().map(|s| s.slot).collect();
    if shared.as_ref().is_some_and(|sh| sh.absent) {
        for held in already {
            if !is_shared_slot(&held.slot) || present.contains(&held.slot.as_str()) {
                continue;
            }
            inline.push(held.clone());
            present.push(&held.slot);
        }
    }
    let withdrawn: Vec<&str> = already.iter().map(|s| s.slot.as_str()).filter(|k| !present.contains(k)).collect();
    let labels = |ids: &[&str]| ids.iter().map(|s| label(s)).collect::<Vec<_>>().join(", ");

    let mut parts: Vec<String> = Vec::new();
    if !withdrawn.is_empty() {
        parts.push(format!("Context no longer in effect: {}.", labels(&withdrawn)));
    }
    for s in &emitted {
        parts.push(if shared.is_some() && is_shared_slot(s.slot) {
            format!("Updated: this {} replaces every earlier copy, the one in the system prompt included.\n\n{}", label(s.slot), s.content)
        } else {
            s.content.clone()
        });
    }
    let mut notes = vec![format!("{} aggregated system message(s) inlined into user turn as <context> preamble (from {} enabled source block(s))", emitted.len(), emitted_blocks(envelope))];
    if !skipped.is_empty() {
        notes.push(format!("{} slot already in the CLI session, skipped (~{} tokens saved): {}", skipped.len(), grouped(saved), labels(&skipped)));
    }
    if !withdrawn.is_empty() {
        notes.push(format!("{} slot withdrawn, declared no longer in effect: {}", withdrawn.len(), labels(&withdrawn)));
    }
    notes.push("Provider does NOT receive the history field. The CLI session preserves prior turns process-side.".into());
    notes.push("Inspector History tab reflects the topics-app DB; the live CLI session may have additional state from --resume".into());

    let mut payload = ProviderPayload { user_content: message.clone(), inline_slots: Some(inline), ..Default::default() };
    if !parts.is_empty() {
        let preamble = format!("<context>\n{}\n</context>", parts.join("\n\n---\n\n"));
        // A skill invocation stays bare: the preamble travels beside it.
        let side_channel = matches!(envelope.provider_name.as_str(), "claude-code" | "topics");
        match side_channel.then(|| slash_invocation(message, opts.is_slash_command)).flatten() {
            Some(skill) => {
                notes.insert(0, format!("Skill invocation /{skill}: message sent bare, <context> delivered as a separate content block before it"));
                payload.slash_context = Some(preamble);
            }
            None => payload.user_content = format!("{preamble}\n\n{message}"),
        }
    }
    payload.adaptation_notes = notes;
    payload
}
