//! Previews of chats: the flow of a card, for a chat that works in its own worktree.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use topics_server_core::paths;

use super::gates::is_evidence_page;
use super::manager::{lock, PreviewManager};
use super::types::PREVIEW_NOTE_PREFIX;
use crate::ports::preview::{HostResult, PreviewHost};

pub const CHAT_SOURCE_PREFIX: &str = "chat:";

pub fn chat_source_id(topic_id: &str) -> String {
    format!("{CHAT_SOURCE_PREFIX}{topic_id}")
}

pub fn is_chat_source(source_id: &str) -> bool {
    source_id.starts_with(CHAT_SOURCE_PREFIX)
}

/// Keys are source ids.
#[derive(Default)]
pub(super) struct ChatState {
    /// The idle clock of each chat: its number, and the task that waits.
    timers: HashMap<String, (u64, tokio::task::AbortHandle)>,
    next_timer: u64,
    booting: HashSet<String>,
    /// The refusal each chat was already told: one line per reason, not one per turn.
    told_denied: HashMap<String, String>,
}

/// Leaves the chat free for the next start however the run ends.
struct Booting<'a, H: PreviewHost>(&'a PreviewManager<H>, &'a str);

impl<H: PreviewHost> Drop for Booting<'_, H> {
    fn drop(&mut self) {
        lock(&self.0 .0.chats).booting.remove(self.1);
    }
}

impl<H: PreviewHost> PreviewManager<H> {
    /// The end of a turn restarts the idle clock of a live preview.
    pub fn note_chat_turn(&self, topic_id: &str) {
        if self.live(&chat_source_id(topic_id)).is_some() {
            self.arm_idle(topic_id);
        }
    }

    fn arm_idle(&self, topic_id: &str) {
        let key = chat_source_id(topic_id);
        let mut chats = lock(&self.0.chats);
        chats.next_timer += 1;
        let number = chats.next_timer;
        let (manager, topic_id, source_id) = (self.clone(), topic_id.to_owned(), key.clone());
        let waiting = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(manager.0.chat_idle_ms)).await;
            {
                let mut chats = lock(&manager.0.chats);
                if chats.timers.get(&source_id).is_none_or(|(current, _)| *current != number) {
                    return;
                }
                // Out of the map before the teardown: from here nobody can cancel it.
                chats.timers.remove(&source_id);
            }
            manager.log(&format!("[preview] chat {topic_id} idle: switching its preview off"));
            manager.teardown(&source_id).await;
        });
        if let Some((_, old)) = chats.timers.insert(key, (number, waiting.abort_handle())) {
            old.abort();
        }
    }

    pub(super) fn clear_idle(&self, source_id: &str) {
        if let Some((_, waiting)) = lock(&self.0.chats).timers.remove(source_id) {
            waiting.abort();
        }
    }

    /// Starts the preview of a chat and says how it went in the chat. `auto`: the
    /// end of a turn, not the button, so it needs interface files in the diff and
    /// keeps a "no" to itself.
    pub async fn ensure_for_chat(&self, topic_id: &str, auto: bool) {
        let key = chat_source_id(topic_id);
        if !lock(&self.0.chats).booting.insert(key.clone()) {
            return;
        }
        let _booting = Booting(self, &key);
        if let Err(error) = self.start_for_chat(topic_id, &key, auto).await {
            self.log_error(&format!("[preview] ensureForChat failed for {topic_id}"), &error);
        }
    }

    async fn say(&self, topic_id: &str, content: String, media: &[String]) {
        if let Err(error) = self.0.host.post_chat_message(topic_id, &content, media).await {
            self.log_error(&format!("[preview] postChatMessage failed for {topic_id}"), &error);
        }
    }

    async fn start_for_chat(&self, topic_id: &str, key: &str, auto: bool) -> HostResult<()> {
        let host = &self.0.host;
        let Some(wt) = self.worktree_for(key).await? else {
            if !auto {
                let text = format!("{PREVIEW_NOTE_PREFIX} non disponibile. Questa chat non lavora in un worktree suo: nel checkout vivo l'app vera è già l'anteprima.");
                self.say(topic_id, text, &[]).await;
            }
            return Ok(());
        };
        if auto {
            if !host.touches_interface(&wt).await.unwrap_or(false) {
                return Ok(());
            }
            // No start command: stay quiet.
            if host.resolve_command(key, &wt)?.is_none() {
                return Ok(());
            }
        }
        if self.live(key).is_none() {
            // Chats do not go through the dispatcher: the cap keeps them from piling
            // up servers. The button makes room by closing the oldest one.
            let chats = self.list_chats();
            if chats.len() >= self.0.max_chats {
                if auto {
                    return Ok(());
                }
                self.teardown(&chat_source_id(&chats[0].topic_id)).await;
            }
            if let Some(denied) = host.admit_chat_preview().await?.filter(|denied| !denied.is_empty()) {
                let told = lock(&self.0.chats).told_denied.get(key) == Some(&denied);
                if !auto || !told {
                    lock(&self.0.chats).told_denied.insert(key.to_owned(), denied.clone());
                    let button = if auto { " Il pulsante «Anteprima» resta disponibile." } else { "" };
                    self.say(topic_id, format!("{PREVIEW_NOTE_PREFIX} non avviata: {denied}{button}"), &[]).await;
                }
                return Ok(());
            }
            lock(&self.0.chats).told_denied.remove(key);
        }
        let boot = self.boot_preview(key, None).await?;
        let url = match boot.outcome {
            Ok(url) => url,
            Err(reason) => {
                if boot.attempted || !auto {
                    self.say(topic_id, format!("{PREVIEW_NOTE_PREFIX} non avviata. {reason}."), &[]).await;
                }
                return Ok(());
            }
        };
        self.arm_idle(topic_id);
        if let Some(page) = host.fetch_page(&url).await.filter(|page| !is_evidence_page(page)) {
            let why = if page.status >= 400 { format!("ha risposto {}", page.status) } else { "mostra una pagina di placeholder".into() };
            let text = format!("{PREVIEW_NOTE_PREFIX} viva su {url}, ma {why}. Il worktree probabilmente non ha un bundle costruito.");
            self.say(topic_id, text, &[]).await;
            return Ok(());
        }
        let short: String = topic_id.chars().filter(char::is_ascii_alphanumeric).take(12).collect();
        let out_path = paths::text(&paths::join(self.0.media_dir.as_ref(), &format!("chat-{short}.png")));
        let mut shot = self.capture(&url, &out_path, key).await;
        if shot && host.blank_shot(&out_path)? {
            shot = false;
        }
        if shot && host.empty_app_shell(&url).await {
            shot = false;
        }
        if shot {
            self.say(topic_id, format!("{PREVIEW_NOTE_PREFIX} viva su {url}"), &[out_path]).await;
        } else {
            self.say(topic_id, format!("{PREVIEW_NOTE_PREFIX} viva su {url}, screenshot non catturato."), &[]).await;
        }
        Ok(())
    }

    /// The photo both flows take. A failure is logged and reads as "no photo".
    pub(super) async fn capture(&self, url: &str, out_path: &str, source_id: &str) -> bool {
        let shot = async {
            self.0.host.ensure_media_dir()?;
            self.0.host.screenshot(url, out_path, 1440).await
        };
        shot.await.unwrap_or_else(|error| {
            self.log_error(&format!("[preview] screenshot failed for {source_id}"), &error);
            false
        })
    }
}
