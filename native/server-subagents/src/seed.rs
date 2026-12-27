//! The first prompt of a CLI child: typed into its TUI once that is ready,
//! checked on screen, submitted and confirmed by the transcript
//! (`seedAgentPrompt` of `terminal-children.ts`).

use std::sync::Arc;
use std::time::Duration;

use topics_server_native_agent::subagent::types::ChildRef;

use crate::{discovery, Inner};
use topics_server_agents_around::agents::subagent_seed::{composer_holds_prompt, prompt_as_paste, trust_dialog_showing, trust_dialog_step, TrustStep};
use topics_server_agents_around::terminals::terminal_suspend_key::without_suspend_key;

const READY_HINTS: [&str; 5] = ["for shortcuts", "│ >", "╭─", "Bypassing", "Welcome to Claude"];

async fn sleep(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

impl Inner {
    fn alive(&self, id: &str) -> Option<crate::Term> {
        self.terminals.get(id).ok().flatten()
    }

    async fn buffer_of(&self, id: &str) -> String {
        self.terminals.buffer(id).await.unwrap_or_default()
    }

    async fn type_into(&self, id: &str, data: String) {
        if let Err((_, error)) = self.terminals.write(id, data).await {
            eprintln!("[Terminal] seedAgentPrompt: writing to {id} failed: {error}");
        }
    }

    /// The child's transcript holds the user record carrying its prompt.
    fn prompt_accepted(&self, id: &str, accept: Option<&str>) -> Option<bool> {
        let term = self.alive(id)?;
        let mut child: ChildRef = self.child_ref(&term);
        self.adopt_transcript(&mut child);
        let Some(session) = child.claude_session_id.as_deref().filter(|s| !s.is_empty()) else { return Some(false) };
        let Ok(text) = std::fs::read(self.transcript_of(&child.cwd, session)) else { return Some(false) };
        let lines: Vec<String> = String::from_utf8_lossy(&text).split('\n').map(str::to_string).collect();
        let snippet = accept.or(child.spawn_prompt_snippet.as_deref()).unwrap_or_default();
        Some(discovery::transcript_has_prompt(&lines, snippet))
    }

    /// Move onto «Yes» and only then press Enter: Enter on the default
    /// «No, exit» kills the child.
    async fn accept_trust_dialog(&self, id: &str) -> bool {
        let mut last = TrustStep::Wait;
        for _ in 0..60 {
            if self.alive(id).is_none() {
                return false;
            }
            last = trust_dialog_step(&self.buffer_of(id).await);
            match last {
                TrustStep::Accept => {
                    eprintln!("[Terminal] seedAgentPrompt: {id} hit the folder-trust dialog in its cwd, accepting it");
                    self.type_into(id, "\r".into()).await;
                    sleep(500).await;
                    return true;
                }
                TrustStep::Down => self.type_into(id, "\x1b[B".into()).await,
                TrustStep::Wait => {}
            }
            sleep(500).await;
        }
        eprintln!("[Terminal] seedAgentPrompt: {id} is stuck on the folder-trust dialog (last step: {}), cursor never reached «Yes»; not pressing Enter", last.as_str());
        false
    }

    pub(crate) async fn seed_prompt(self: Arc<Self>, id: String, prompt: String, accept: Option<String>) {
        let session_type = self.alive(&id).map(|t| t.session_type);
        let typed = without_suspend_key(session_type.as_deref(), &prompt).into_owned();
        // Wait for the input box to be drawn (best effort, about 8 s).
        let (mut last_len, mut stable) = (usize::MAX, 0);
        for _ in 0..40 {
            sleep(200).await;
            if self.alive(&id).is_none() {
                eprintln!("[Terminal] seedAgentPrompt: {id} exited before its composer appeared");
                return;
            }
            let screen = self.buffer_of(&id).await;
            // Before the hints: the dialog's borders satisfy them too.
            if !screen.is_empty() && trust_dialog_showing(&screen) {
                if !self.accept_trust_dialog(&id).await {
                    return;
                }
                (last_len, stable) = (usize::MAX, 0);
                continue;
            }
            if !screen.is_empty() && READY_HINTS.iter().any(|h| screen.contains(h)) {
                break;
            }
            if !screen.is_empty() && screen.len() == last_len {
                stable += 1;
                if stable >= 2 {
                    break;
                }
            } else {
                stable = 0;
            }
            last_len = screen.len();
        }
        if self.alive(&id).is_none() {
            return;
        }
        // Get the text into the composer: a write before the TUI reads is dropped.
        let mut echoed = false;
        for _ in 0..6 {
            if echoed {
                break;
            }
            if self.alive(&id).is_none() {
                return;
            }
            if !composer_holds_prompt(&self.buffer_of(&id).await, &typed) {
                self.type_into(&id, prompt_as_paste(&typed)).await;
            }
            for _ in 0..6 {
                sleep(300).await;
                if self.alive(&id).is_none() {
                    return;
                }
                if composer_holds_prompt(&self.buffer_of(&id).await, &typed) {
                    echoed = true;
                    break;
                }
            }
        }
        if !echoed {
            self.type_into(&id, prompt_as_paste(&typed)).await;
            sleep(300).await;
        }
        // Submit and confirm; press Enter again only, never type again.
        for _ in 0..4 {
            if self.alive(&id).is_none() {
                return;
            }
            self.type_into(&id, "\r".into()).await;
            for _ in 0..12 {
                sleep(500).await;
                match self.prompt_accepted(&id, accept.as_deref()) {
                    None => {
                        eprintln!("[Terminal] seedAgentPrompt: {id} exited before accepting its prompt");
                        return;
                    }
                    Some(true) => return,
                    Some(false) => {}
                }
            }
        }
        eprintln!("[Terminal] seedAgentPrompt: {id} never acknowledged its prompt (echoed={echoed})");
    }

    /// Adopt the child's real transcript id shortly after start.
    pub(crate) async fn capture_session_id(self: Arc<Self>, id: String) {
        for _ in 0..20 {
            sleep(1000).await;
            let Some(term) = self.alive(&id) else { return };
            let mut child = self.child_ref(&term);
            if self.adopt_transcript(&mut child) {
                self.terminals.broadcast_sessions();
                return;
            }
        }
    }
}
