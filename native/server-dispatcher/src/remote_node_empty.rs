//! A run on the other machine that produced nothing goes back home
//! (`task-dispatcher-remote-node-empty.ts`). Closed when the prior delivery is
//! already in this machine's main, to review when a person asked for more or the
//! same block came back, else back to the queue with the node skipped or the card
//! pinned here.

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Map, Value};
use topics_server_core::js;

use crate::api::Task;
use crate::ports_helpers::EmptyRunHost;
use crate::support::utf16_prefix;

const HUMAN_AUTHOR: &str = "user";
/// The mark `tasks/status.ts` leaves on a card a person sent back.
const HUMAN_ACTOR: &str = "human";

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn last_human_word(host: &dyn EmptyRunHost, comments: &[Value]) -> Option<String> {
    comments
        .iter()
        .rev()
        .find(|c| text(c, "author") == Some(HUMAN_AUTHOR) && host.is_thread_speech(c))
        .map(|c| text(c, "content").unwrap_or_default().to_owned())
}

/// The words an agent writes when the card needs the Mac. ASCII case folding, as `/i`.
static NEEDS_MAC_WORDS: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i-u)serve (?:il|un) (?:nodo )?mac(?:os)?\b|serve macos|richiede (?:il )?mac\b|nessun browser|senza browser|non ha (?:un )?browser|no browser|needs (?:the |a )?mac\b|requires (?:the |a )?mac\b|macos only").ok() // allow-italian: the words an agent writes
});

/// The last thing an agent said on the card.
fn last_agent_word<'a>(host: &dyn EmptyRunHost, comments: &'a [Value]) -> Option<&'a str> {
    comments
        .iter()
        .rev()
        .find(|c| !matches!(text(c, "author"), Some(HUMAN_AUTHOR | "system")) && host.is_thread_speech(c))
        .map(|c| text(c, "content").unwrap_or_default())
}

pub fn agent_says_needs_mac(host: &dyn EmptyRunHost, comments: &[Value]) -> bool {
    let re = NEEDS_MAC_WORDS.as_ref();
    last_agent_word(host, comments).is_some_and(|words| re.is_some_and(|re| re.is_match(words)))
}

/// The card's `requires` plus the node's; the node's OS replaces the card's.
pub fn merge_requires(card: Option<&[String]>, node: &[String]) -> Vec<String> {
    let node_names_os = node.iter().any(|r| r.starts_with("os:"));
    let kept = card.unwrap_or_default().iter().filter(|r| !node_names_os || !r.starts_with("os:"));
    let mut out: Vec<String> = kept.chain(node).cloned().collect();
    // The default `sort()` of JavaScript compares UTF-16 units.
    out.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    out.dedup();
    out
}

/// What a node's report says about where the card can run.
#[derive(Debug, Clone, Default)]
pub struct NodeNeeds {
    pub reported: Option<Vec<String>>,
    /// Null = the node never reported.
    pub capabilities: Value,
}

fn strings(value: Option<&Value>) -> Option<Vec<String>> {
    Some(value?.as_array()?.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

fn requires_to_leave_node(host: &dyn EmptyRunHost, comments: &[Value], declared: Option<&[String]>, node: Option<&NodeNeeds>) -> Option<Vec<String>> {
    if agent_says_needs_mac(host, comments) {
        return Some(merge_requires(declared, &["os:macos".to_owned()]));
    }
    let node = node?;
    let reported = node.reported.as_deref().filter(|r| !r.is_empty())?;
    host.lacks_capabilities(&node.capabilities, reported).then(|| merge_requires(declared, reported))
}

fn task_id(task: &Task) -> &str {
    text(task, "id").unwrap_or_default()
}

/// Back in the queue with `requires` declared and the node's pin taken off.
/// `Ok(None)` = nothing says the node cannot run it, the card was not touched.
pub fn leave_unfit_node(host: &dyn EmptyRunHost, task: &Task, node_name: &str, node: Option<&NodeNeeds>) -> Result<Option<bool>, String> {
    let id = task_id(task);
    let declared = strings(task.get("requires"));
    let comments = host.comments(id)?;
    let Some(requires) = requires_to_leave_node(host, &comments, declared.as_deref(), node) else { return Ok(None) };
    let done = (|| -> Result<(), String> {
        host.release_and_requeue(id)?;
        host.emit(&host.update(id, "agent", json!({ "machineId": null, "requires": requires }))?);
        host.add_service_comment(id, &format!(
            "L'agente su «{node_name}» ha detto che quel nodo non basta per questa card. La rimetto in coda dichiarando requires {}: non viene più fissata a quel nodo.", // allow-italian: card thread text
            requires.join(", ")
        ))
    })();
    Ok(Some(match done {
        Ok(()) => true,
        Err(err) => {
            host.log(&format!("nodo: la card {id} che il nodo non può lavorare non è tornata in coda"), Some(&err)); // allow-italian: dispatcher log
            false
        }
    }))
}

/// The block an empty run reports: the last agent words squeezed to letters and digits.
pub fn empty_run_block(host: &dyn EmptyRunHost, comments: &[Value]) -> Option<String> {
    let lower = last_agent_word(host, comments)?.to_lowercase();
    let words: Vec<&str> = lower.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())).filter(|w| !w.is_empty()).collect();
    let signature = utf16_prefix(&words.join(" "), 160);
    (!signature.is_empty()).then_some(signature)
}

/// The block of the last empty run per card, kept across a server restart.
#[derive(Default)]
pub struct EmptyRunBlocks {
    file: Option<PathBuf>,
    blocks: Map<String, Value>,
}

impl EmptyRunBlocks {
    pub fn persist_to(&mut self, file: PathBuf) {
        // An unreadable file starts empty.
        let saved = std::fs::read_to_string(&file).ok().and_then(|raw| serde_json::from_str::<Map<String, Value>>(&raw).ok());
        self.blocks.extend(saved.unwrap_or_default());
        self.file = Some(file);
    }
    fn save(&self) {
        if let Some(file) = &self.file {
            // Best effort.
            let _ = std::fs::write(file, js::stringify(&Value::Object(self.blocks.clone())));
        }
    }
    pub fn get(&self, key: &str) -> Option<&str> {
        self.blocks.get(key).and_then(Value::as_str)
    }
    pub fn set(&mut self, key: &str, block: &str) {
        self.blocks.insert(key.to_owned(), block.into());
        self.save();
    }
    pub fn delete(&mut self, key: &str) -> bool {
        let had = self.blocks.shift_remove(key).is_some();
        self.save();
        had
    }
}

pub const EMPTY_RUN_PIN_MS: i64 = 6 * 60 * 60_000;

/// `true` = the card is back in the queue (or closed) and the caller has nothing more to do.
pub async fn return_empty_node_run_to_todo(
    host: &dyn EmptyRunHost,
    last_block: Option<&RefCell<EmptyRunBlocks>>,
    task: &Task,
    node_name: &str,
    node: Option<&NodeNeeds>,
) -> Result<bool, String> {
    let id = task_id(task);
    // A second empty run with the very same block becomes a question for a person.
    let block = empty_run_block(host, &host.comments(id)?);
    let mut repeated = false;
    if let (Some(block), Some(blocks)) = (&block, last_block) {
        let mut blocks = blocks.borrow_mut();
        repeated = blocks.get(id) == Some(block.as_str());
        blocks.set(id, block);
    }
    // The last recorded delivery already inside our main: nothing to redo.
    let prior = text(task, "deliveryCommit").or_else(|| text(task, "priorCommit")).filter(|c| !c.is_empty());
    let repo = match prior {
        Some(_) if host.has_delivery_landed() => host.repo_path_of_task(id).filter(|p| !p.is_empty()),
        _ => None,
    };
    if let (Some(prior), Some(repo)) = (prior, repo) {
        let landed = match host.delivery_landed(&repo, prior).await {
            Ok(landed) => landed,
            Err(err) => {
                host.log(&format!("nodo: sonda già-su-main fallita per {id}"), Some(&err)); // allow-italian: dispatcher log
                None
            }
        };
        // Sent back by the post-land red: its work is on main and still owes a fix.
        let main_red = landed == Some(true)
            && host.reopened_by_main_red(&host.comments(id)?)
            && host.main_is_red(&repo).await.unwrap_or(true);
        if landed != Some(true) || main_red {
            // Falls through to the requeue below.
        } else if text(task, "reopenedActor") != Some(HUMAN_ACTOR) {
            let reason = format!(
                "La corsa su «{node_name}» è finita senza nessun commit: il lavoro consegnato ({}) è già dentro main, niente da rifare.", // allow-italian: card thread text
                utf16_prefix(prior, 8)
            );
            match host.settle_landed(id, &reason) {
                Ok(Some(closed)) if text(&closed, "status") == Some("done") => {
                    host.emit(&closed);
                    return Ok(true);
                }
                Ok(_) => {}
                Err(err) => host.log(&format!("nodo: chiusura della card già atterrata fallita per {id}"), Some(&err)), // allow-italian: dispatcher log
            }
        } else {
            // A person sent it back after it landed: review, not done.
            let sent_back = (|| -> Result<(), String> {
                let words = last_human_word(host, &host.comments(id)?)
                    .unwrap_or_else(|| "(testo non trovato nel thread)".to_owned()); // allow-italian: card thread text
                host.release_and_requeue(id)?;
                // `human` is the permission axis: a system bounce to review is not a delivery.
                host.emit(&host.update(id, "human", json!({ "status": "review" }))?);
                host.add_service_comment(id, &format!(
                    "La corsa su «{node_name}» è finita senza nessun commit: il nodo non ha fatto niente, il rimando chiedeva: \"{words}\"" // allow-italian: card thread text
                ))
            })();
            match sent_back {
                Ok(()) => return Ok(true),
                Err(err) => host.log(&format!("nodo: la card rimandata {id} non è tornata in review"), Some(&err)), // allow-italian: dispatcher log
            }
        }
    }
    // After the "already in main" verdict: a card whose work landed is closed, not asked about.
    if let (true, Some(blocks)) = (repeated, last_block) {
        let asked = (|| -> Result<(), String> {
            host.release_and_requeue(id)?;
            host.emit(&host.update(id, "human", json!({ "status": "review" }))?);
            host.add_service_comment(id, &format!(
                "La corsa su «{node_name}» è tornata senza commit e con lo stesso blocco della volta prima. Non la rilancio da sola: serve una decisione (cambiare la card, toglierle il blocco o chiuderla)." // allow-italian: card thread text
            ))
        })();
        match asked {
            Ok(()) => {
                blocks.borrow_mut().delete(id);
                return Ok(true);
            }
            Err(err) => host.log(&format!("nodo: la card {id} con lo stesso blocco non è andata in review"), Some(&err)), // allow-italian: dispatcher log
        }
    }
    // The agent said this node is not enough: declare it, so the card is never fixed to it again.
    if let Some(left) = leave_unfit_node(host, task, node_name, node)? {
        return Ok(left);
    }
    let description = text(task, "description").or_else(|| text(task, "descriptionPreview"));
    let mac_only = host.names_mac_only_paths(text(task, "text"), description);
    let overflowed = text(task, "overflowedAt").is_some_and(|s| !s.is_empty());
    if !overflowed && !mac_only {
        return Ok(false);
    }
    if !mac_only && host.has_pending_question(&host.comments(id)?) {
        return Ok(false);
    }
    let failed = |err: String| {
        host.log(&format!("nodo: la card {id} vuota non è tornata in coda"), Some(&err)); // allow-italian: dispatcher log
        Ok(false)
    };
    if mac_only {
        // The one permanent pin: the files the card names live on this Mac only.
        let pinned = (|| -> Result<(), String> {
            host.release_and_requeue(id)?;
            host.emit(&host.update(id, "agent", json!({ "machineId": null, "stayLocal": true }))?);
            host.add_service_comment(id, &format!(
                "La corsa su «{node_name}» è finita senza nessun commit: la card usa file che stanno solo su questo Mac. La rimetto in coda qui, «solo Mac»." // allow-italian: card thread text
            ))
        })();
        return pinned.map_or_else(failed, |()| Ok(true));
    }
    // A skip still holding means the card already came back empty from another node.
    let before = text(task, "overflowSkipMachine")
        .filter(|m| !m.is_empty())
        .map(|m| host.name_of(m).unwrap_or_else(|| m.to_owned()))
        .filter(|name| !name.is_empty());
    let requeued = (|| -> Result<(), String> {
        host.release_and_requeue(id)?;
        let machine = text(task, "machineId").filter(|m| !m.is_empty());
        let until = js::iso_time(host.now_ms() + EMPTY_RUN_PIN_MS);
        let patch = match (machine, &before) {
            (Some(machine), None) => json!({ "machineId": null, "overflowSkip": { "machineId": machine, "until": until } }),
            _ => json!({ "machineId": null, "stayLocal": true, "stayLocalUntil": until }),
        };
        host.emit(&host.update(id, "agent", patch)?);
        let content = match &before {
            Some(before) => format!("Anche la corsa su «{node_name}» è finita senza nessun commit, dopo quella su «{before}»: la rimetto in coda qui, «solo Mac» per 6 ore. Qui ci sono gli strumenti che ai nodi possono mancare, e la corsa finisce in review come ogni altra."), // allow-italian: card thread text
            None => format!("La corsa su «{node_name}» è finita senza nessun commit: forse lì manca uno strumento che questa card usa. La rimetto in coda: per 6 ore non torna lì, ma può andare su un'altra macchina appena una ha un posto libero."), // allow-italian: card thread text
        };
        host.add_service_comment(id, &content)
    })();
    requeued.map_or_else(failed, |()| Ok(true))
}
