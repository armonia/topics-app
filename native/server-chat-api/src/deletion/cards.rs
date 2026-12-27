//! `server/lib/chat-memory-cards.ts`: the general memory cards born from a
//! chat. The only recorded provenance is the `originSessionId` Claude Code
//! writes in a card's front matter: a card without it is never guessed.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

use super::disk::{exists, remove_files, replace_file};

pub struct Card {
    pub file: String,
    pub name: String,
    pub description: String,
}

/// One memory folder of the machine.
pub struct CardStore {
    pub id: String,
    /// Short name of the store, as the memory page says it.
    pub label: String,
    pub path: PathBuf,
    pub cards: Vec<Card>,
}

#[allow(clippy::unwrap_used)] // Constant patterns, compiled by the tests.
static FRONT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\A---\r?\n((?s:.*?))\r?\n---(?:\r?\n|\z)").unwrap());
#[allow(clippy::unwrap_used)]
static ORIGIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?m)^\s*originSessionId:\s*["']?([0-9A-Za-z_-]+)"#).unwrap());

/// The session a card says it was born in, or `None` when it does not say.
fn card_origin(text: &str) -> Option<String> {
    let front = FRONT.captures(text)?;
    Some(ORIGIN.captures(front.get(1)?.as_str())?[1].to_string())
}

/// The cards born in these sessions, and how many cards of `home` (the chat's
/// own memory folder) record no origin.
pub fn cards_of(stores: &[CardStore], sessions: &HashSet<&str>, home: Option<&Path>) -> (Vec<Value>, usize) {
    let mut cards = Vec::new();
    let mut without_origin = 0;
    for store in stores {
        for card in &store.cards {
            let text = fs::read(store.path.join(&card.file)).unwrap_or_default();
            match card_origin(&String::from_utf8_lossy(&text)) {
                None => without_origin += usize::from(home == Some(store.path.as_path())),
                Some(origin) if sessions.contains(origin.as_str()) => cards.push(json!({
                    "storeId": store.id, "store": store.label, "file": card.file, "name": card.name, "description": card.description,
                })),
                Some(_) => {}
            }
        }
    }
    (cards, without_origin)
}

/// Removes a card and its line in the store's index. No backup copy: the person asked for it to be gone.
pub fn remove_card(store: &CardStore, file: &str) -> Result<(), String> {
    if !store.cards.iter().any(|c| c.file == file) {
        return Ok(());
    }
    remove_files(&[store.path.join(file)])?;
    let index = store.path.join("MEMORY.md");
    if !exists(&index) {
        return Ok(());
    }
    let text = fs::read_to_string(&index).map_err(|e| format!("{}: {e}", index.display()))?;
    let (plain, dotted) = (format!("]({file})"), format!("](./{file})"));
    let kept: Vec<&str> = text.split('\n').filter(|line| !line.contains(&plain) && !line.contains(&dotted)).collect();
    if kept.len() == text.split('\n').count() {
        return Ok(());
    }
    replace_file(&index, kept.join("\n").as_bytes())
}
