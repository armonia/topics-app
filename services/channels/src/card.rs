//! Every background job of Jarvis has its card on the Topics board ("everything goes through the kanban").
//! `jc bg start` opens it (or reuses the one its thread already has), `done` moves it to Review with a short
//! outcome, `fail` writes the reason. Best effort: a Topics that does not answer never stops a job.
use serde_json::{Value, json};

/// The name the board shows for what we do, instead of the generic API caller.
const SIGNATURE: &str = "Jarvis";
/// The outcome on the card is short on purpose: four plain lines.
const OUTCOME_LINES: usize = 4;
const OUTCOME_CHARS: usize = 600;

pub struct Topics {
    base: String,
    token: String,
    project: String,
}

/// The card a job works on: id, project and the link a person can open.
#[derive(Debug, Clone, PartialEq)]
pub struct Card {
    pub id: String,
    pub project: String,
    pub link: String,
}

/// At most four non-empty lines, each trimmed, the whole under a size cap.
pub fn outcome(text: &str) -> String {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).take(OUTCOME_LINES).collect();
    lines.join("\n").chars().take(OUTCOME_CHARS).collect()
}

impl Topics {
    /// `project` is an id, a slug or a name; the caller resolves the default (`card_project` in engine.json).
    pub fn new(base: String, token: String, project: &str) -> Topics {
        Topics { base, token, project: project.trim().to_string() }
    }

    pub(crate) fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        let agent = crate::engine::http(20);
        let url = format!("{}{path}", self.base);
        let bearer = format!("Bearer {}", self.token);
        let r = match (method, body) {
            ("GET", _) => agent.get(&url).header("x-agent-token", &self.token).header("authorization", &bearer).header("x-topics-agent", SIGNATURE).call(),
            ("POST", Some(b)) => agent.post(&url).header("x-agent-token", &self.token).header("authorization", &bearer).header("x-topics-agent", SIGNATURE).header("x-topics-source", "jarvis-channels").send_json(b),
            ("PATCH", Some(b)) => agent.patch(&url).header("x-agent-token", &self.token).header("authorization", &bearer).header("x-topics-agent", SIGNATURE).send_json(b),
            _ => return Err("metodo".into()),
        };
        let mut r = r.map_err(|e| format!("Topics non risponde: {e}"))?;
        let code = r.status().as_u16();
        let v = r.body_mut().read_json::<Value>().unwrap_or(Value::Null);
        if (200..300).contains(&code) { Ok(v) } else { Err(format!("Topics: HTTP {code} su {method} {path}")) }
    }

    pub fn link_of(&self, id: &str) -> String {
        self.link(id)
    }

    fn link(&self, id: &str) -> String {
        format!("{}/task/{id}", self.base)
    }

    fn project_id(&self) -> Result<String, String> {
        let v = self.call("GET", "/api/projects", None)?;
        let list = v["projects"].as_array().or_else(|| v.as_array()).ok_or("elenco progetti illeggibile")?;
        if self.project.is_empty() {
            return Err("progetto predefinito non configurato (`card_project` in engine.json)".into());
        }
        let want = self.project.to_lowercase();
        list.iter()
            .filter(|p| !p["archived"].as_bool().unwrap_or(false))
            .find(|p| ["id", "slug", "name"].iter().any(|k| p[k].as_str().is_some_and(|s| s.to_lowercase() == want)))
            .and_then(|p| p["id"].as_str().map(str::to_string))
            .ok_or_else(|| format!("progetto «{}» non trovato", self.project))
    }

    /// A card that already exists, by id or id prefix (what threads store): its full id and project.
    pub fn find(&self, card: &str) -> Result<Card, String> {
        let v = self.call("GET", "/api/all-boards/tasks", None)?;
        let t = v["tasks"].as_array().into_iter().flatten().find(|t| t["id"].as_str().is_some_and(|id| id == card || id.starts_with(card))).ok_or(format!("card {card} non trovata"))?;
        let (id, project) = (t["id"].as_str().unwrap_or_default(), t["projectId"].as_str().unwrap_or_default());
        Ok(Card { id: id.into(), project: project.into(), link: self.link(id) })
    }

    /// Opens a card for a job, assigned to Jarvis and already In Progress.
    pub fn open(&self, title: &str, thread_link: Option<&str>) -> Result<Card, String> {
        let project = self.project_id()?;
        let description = thread_link.map(|l| format!("Thread Discord: {l}"));
        // The channel chat the job runs for (set by the turn): the card says which channel it came from. Display only.
        let channel = crate::envvar::var("JARVIS_ORIGIN_TOPIC_ID").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let v = self.call("POST", &format!("/api/boards/{project}/tasks"), Some(&json!({ "text": title, "assignee": "Jarvis", "description": description, "createdBy": "agent:jarvis", "channelTopicId": channel })))?;
        let id = v["id"].as_str().or_else(|| v["task"]["id"].as_str()).ok_or("Topics non ha dato l'id della card")?.to_string();
        let card = Card { link: self.link(&id), id, project };
        self.start(&card)?;
        Ok(card)
    }

    /// Takes an existing card to In Progress, assigned to Jarvis.
    pub fn start(&self, card: &Card) -> Result<(), String> {
        self.call("PATCH", &format!("/api/boards/{}/tasks/{}", card.project, card.id), Some(&json!({ "status": "in_progress", "assignee": "Jarvis" }))).map(|_| ())
    }

    pub fn comment(&self, card: &Card, text: &str) -> Result<(), String> {
        self.call("POST", &format!("/api/boards/{}/tasks/{}/comments", card.project, card.id), Some(&json!({ "content": text, "author": SIGNATURE, "quiet": true }))).map(|_| ())
    }

    /// Job finished well: the outcome as a comment, then the card goes to Review.
    pub fn done(&self, card: &Card, text: &str) -> Result<(), String> {
        let o = outcome(text);
        self.comment(card, &if o.is_empty() { "Lavoro finito.".to_string() } else { o })?;
        self.call("PATCH", &format!("/api/boards/{}/tasks/{}", card.project, card.id), Some(&json!({ "status": "review" }))).map(|_| ())
    }

    /// Job failed: the reason on the card, which stays where it is.
    pub fn fail(&self, card: &Card, text: &str) -> Result<(), String> {
        let o = outcome(text);
        self.comment(card, &format!("Lavoro fallito: {}", if o.is_empty() { "nessun motivo scritto" } else { &o }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_outcome_is_four_lines_at_most() {
        assert_eq!(outcome("a\n\n  b \nc\nd\ne\nf"), "a\nb\nc\nd");
        assert_eq!(outcome("   "), "");
        assert_eq!(outcome(&"x".repeat(2000)).chars().count(), OUTCOME_CHARS);
    }
}
