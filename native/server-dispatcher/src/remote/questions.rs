//! The questions of a card whose agent works on a node (`server/services/node-questions.ts`): they come here with the
//! run's report, and the answers go back over the run's own channel, without stopping it.

use serde_json::{json, Value};

use super::{string, strings, text, NodeSlot, RemoteNodeLane};

/// Written on the card when the agent had already withdrawn the question the person answered.
const ANSWER_TOO_LATE: &str = "La domanda era già stata ritirata dall'agente quando la tua risposta è arrivata: resta scritta qui."; // allow-italian: a card note for the person

impl RemoteNodeLane {
    async fn picture_here(&self, task_id: &str, node: &NodeSlot, question_id: &str, path: &str) -> Option<String> {
        self.mirrored_media(task_id, node, &json!({ "id": question_id, "media": [path] })).await.media.into_iter().next()
    }

    async fn with_pictures_here(&self, task_id: &str, node: &NodeSlot, question: &Value) -> Value {
        let id = string(question, "id");
        let mut here = question.clone();
        let mut images = Vec::new();
        for path in strings(question, "images") {
            images.extend(self.picture_here(task_id, node, id, &path).await);
        }
        for option in here["options"].as_array_mut().into_iter().flatten() {
            let Some(path) = option["image"].as_str().map(str::to_owned) else { continue };
            let local = self.picture_here(task_id, node, id, &path).await;
            match (local, option.as_object_mut()) {
                (Some(local), Some(option)) => { option.insert("image".into(), local.into()); }
                (None, Some(option)) => { option.remove("image"); }
                _ => {}
            }
        }
        if let Some(map) = here.as_object_mut() {
            map.remove("images");
            if !images.is_empty() {
                map.insert("images".into(), json!(images));
            }
        }
        here
    }

    /// An older node does not send the list: absent is «does not say», not «asks nothing».
    pub(super) async fn mirror_node_questions(&self, task_id: &str, node: &mut NodeSlot, report: &Value) {
        let Some(questions) = report.get("questions").and_then(Value::as_array) else { return };
        let mut listed = Vec::new();
        for question in questions {
            let id = string(question, "id").to_owned();
            listed.push(if node.asked.contains(&id) { question.clone() } else { self.with_pictures_here(task_id, node, question).await });
            node.asked.insert(id);
        }
        match self.host.mirror_questions(task_id, &listed) {
            Ok(Some(card)) => self.host.emit(&card),
            Ok(None) => {}
            Err(err) => self.log_error(&format!("node: questions of {task_id} not mirrored"), &err),
        }
    }

    /// Hands the node the answers it is owed. `no_road`: the caller starts the run over with them in its brief.
    pub(super) async fn hand_over_answers(&self, task_id: &str, node: &NodeSlot) -> Option<&'static str> {
        let owed = self.host.owed_answers(task_id)?;
        if node.delegation.is_some() {
            return Some("no_road");
        }
        let given = owed["answers"].as_array().map(Vec::as_slice).unwrap_or_default();
        // `change`: the node may hold an earlier answer to the same question, which this one replaces.
        let answers: Vec<Value> = given.iter().map(|a| json!({ "id": a["id"], "answer": a["answer"], "change": true })).collect();
        let mut input = node.call();
        input["answers"] = answers.into();
        let outcome = match self.ports.answer_run(&input).await {
            Ok(outcome) => outcome,
            Err(err) => {
                self.log_error(&format!("node: answers of {task_id} not sent, tried again at the next round"), &err);
                return None;
            }
        };
        if outcome == "no_road" {
            return Some("no_road");
        }
        match self.host.answers_handed_over(task_id, given) {
            Ok(Some(card)) => self.host.emit(&card),
            Ok(None) => {}
            Err(err) => self.log_error(&format!("node: answers of {task_id} not marked"), &err),
        }
        if outcome == "closed" {
            let _ = self.service_comment(task_id, ANSWER_TOO_LATE, None);
            return Some("closed");
        }
        Some("taken")
    }

    /// Answers given on a card at work on a node leave now, instead of at the next round.
    pub async fn send_answers(&self, task_id: &str) {
        if let Some(node) = self.slot(task_id).and_then(|s| s.node) {
            self.hand_over_answers(task_id, &node).await;
        }
    }

    /// What a new run starts with beside the thread: the answers nobody has read yet, as words and one by one.
    pub(super) fn owed_brief(&self, task_id: &str) -> Option<(String, Vec<Value>)> {
        let owed = self.host.owed_answers(task_id)?;
        Some((text(&owed, "text")?.to_owned(), owed["answers"].as_array().cloned().unwrap_or_default()))
    }
}
