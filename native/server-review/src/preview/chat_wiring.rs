//! The preview of a chat, as the routes and the end of a turn call it.

use std::sync::OnceLock;

use super::chat::chat_source_id;
use super::manager::PreviewManager;
use crate::ports::preview::{PreviewHost, TopicCommands};

/// The manager is born late in the boot: until [`Self::set_manager`] every call
/// about a preview does nothing.
pub struct ChatPreviewWiring<H, C> {
    manager: OnceLock<PreviewManager<H>>,
    commands: C,
}

impl<H: PreviewHost, C: TopicCommands> ChatPreviewWiring<H, C> {
    pub fn new(commands: C) -> Self {
        Self { manager: OnceLock::new(), commands }
    }

    /// Only the first manager counts.
    pub fn set_manager(&self, manager: PreviewManager<H>) {
        let _ = self.manager.set(manager);
    }

    /// The preview button of a chat.
    pub async fn ensure_chat_preview(&self, topic_id: &str) {
        if let Some(manager) = self.manager.get() {
            manager.ensure_for_chat(topic_id, false).await;
        }
    }

    /// The end of a turn restarts the idle clock and, when the turn ended cleanly,
    /// may start a preview in the background.
    pub fn on_chat_turn_end(&self, topic_id: &str, clean: bool) {
        let Some(manager) = self.manager.get() else { return };
        manager.note_chat_turn(topic_id);
        if clean {
            let (manager, topic_id) = (manager.clone(), topic_id.to_owned());
            tokio::spawn(async move { manager.ensure_for_chat(&topic_id, true).await });
        }
    }

    /// Closing or archiving a topic stops its command processes and its preview.
    pub fn stop_topic_processes_and_preview(&self, topic_id: &str) {
        self.commands.stop_topic_command_processes(topic_id);
        self.stop_topic_preview(topic_id);
    }

    /// The sweep of finished chats stops only the preview, the one server Topics
    /// started: a detached job the session left running must outlive an archive.
    pub fn stop_topic_preview(&self, topic_id: &str) {
        if let Some(manager) = self.manager.get() {
            let (manager, source_id) = (manager.clone(), chat_source_id(topic_id));
            tokio::spawn(async move { manager.teardown(&source_id).await });
        }
    }
}
