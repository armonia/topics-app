//! `big-card-tools.ts` and `hand_card_to_person` of `board-tools.ts`: the big
//! cards of the Plan, and a card handed to the person who asked for it.

use serde_json::{json, Map, Value};

use crate::http::Tool;
use crate::js;
use crate::server::{fail, Bridge};

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    js::array(v, key).map_or(&[], Vec::as_slice)
}

fn lines(card: &Value) -> String {
    let text = |v: &Value, key: &str| js::text(js::field(v, key));
    let mut out = vec![format!("Big card «{}»", text(card, "title"))];
    for branch in list(card, "branches") {
        let cards = list(branch, "cards");
        let done = cards.iter().filter(|c| js::string(c, "status") == Some("done")).count();
        out.push(format!("  {}: {done}/{} done", js::string(branch, "area").unwrap_or("(no area)"), cards.len()));
        out.extend(cards.iter().map(|c| format!("    - {} [{}] {}", js::head(&text(c, "id"), 8), text(c, "status"), text(c, "text"))));
    }
    out.join("\n")
}

impl Bridge {
    /// With no `branches` and no `new_title` it reads; otherwise it creates or edits.
    pub(crate) async fn big_card(&self, args: &Value) -> Tool {
        let base = self.session_path("/big-cards");
        let title = js::trim(js::string(args, "title").unwrap_or(""));
        let (branches, new_title) = (js::field(args, "branches"), js::field(args, "new_title"));
        if branches.is_none() && !js::truthy(new_title) {
            let path = if title.is_empty() { base } else { format!("{base}?title={}", js::encode(title)) };
            let found = self.call("GET", &path, None).await?;
            let cards = list(&found, "bigCards");
            return Ok(if cards.is_empty() { "No big card found on this board.".into() } else { cards.iter().map(lines).collect::<Vec<_>>().join("\n\n") });
        }
        if title.is_empty() {
            return fail("big_card: 'title' (string) is required to create or edit");
        }
        let mut body = Map::from_iter([("title".to_string(), json!(title))]);
        for (key, value) in [("newTitle", new_title), ("branches", branches)] {
            if let Some(value) = value {
                body.insert(key.into(), value.clone());
            }
        }
        let saved = self.call("PUT", &base, Some(&Value::Object(body))).await?;
        Ok(match js::field(&saved, "bigCard").filter(|c| js::truthy(Some(c))) {
            Some(card) => lines(card),
            None => format!("Big card «{title}» has no branches left."),
        })
    }

    /// There is no way back from here: giving the card to the AI again is the person's.
    pub(crate) async fn hand_card_to_person(&self, args: &Value) -> Tool {
        let Some(id) = js::filled(args, "task_id") else { return fail("hand_card_to_person: 'task_id' (string) is required") };
        let Some(quote) = js::string(args, "quote").filter(|q| !js::trim(q).is_empty()) else {
            return fail("hand_card_to_person: 'quote' (the person's own words) is required");
        };
        let mut body = json!({ "quote": quote });
        let step = js::filled(args, "step");
        if let Some(step) = step {
            body["step"] = json!(step);
        }
        self.call("POST", &self.session_path(&format!("/tasks/{}/person", js::encode(id))), Some(&body)).await?;
        Ok(match step {
            Some(step) => format!("the {step} step of task {id} is now the person's. Only they can give it back to the AI, from the card."),
            None => format!("task {id} is now in the person's hands: no automation touches it. Only they can give it back, from the card."),
        })
    }
}
