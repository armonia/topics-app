//! `goal-tools.ts`, and the pictures a question must carry.

use serde_json::{json, Value};

use crate::http::Tool;
use crate::js;
use crate::server::{fail, Bridge};

/// `GOAL_STEP_STATUSES` of `shared/types.ts`; the parity test compares them
/// through the schema of `update_goal_steps`.
pub const STEP_STATUSES: [&str; 3] = ["pending", "in_progress", "completed"];

impl Bridge {
    pub(crate) async fn get_goal(&self) -> Tool {
        let res = self.get(&self.session_path("/goal")).await?;
        let Some(g) = js::field(&res, "goal").filter(|g| js::truthy(Some(g))) else {
            let past = js::array(&res, "history").map_or(0, Vec::len);
            return Ok(if past > 0 {
                format!("No active goal on this topic ({past} past goal{}, all closed).", if past == 1 { "" } else { "s" })
            } else {
                "No goal declared on this topic.".into()
            });
        };
        let steps = js::array(g, "steps").filter(|s| !s.is_empty()).map_or_else(String::new, |steps| {
            let rows: Vec<String> = steps
                .iter()
                .map(|s| {
                    let mark = match js::string(s, "status") {
                        Some("completed") => "x",
                        Some("in_progress") => "~",
                        _ => " ",
                    };
                    format!("  [{mark}] {}", js::text(js::field(s, "content")))
                })
                .collect();
            format!("\nSteps:\n{}", rows.join("\n"))
        });
        Ok(format!("Active goal (id={}): {}{steps}", js::text(js::field(g, "id")), js::text(js::field(g, "content"))))
    }

    pub(crate) async fn close_goal(&self, args: &Value) -> Tool {
        let status = match js::string(args, "status") {
            Some(s @ ("achieved" | "abandoned")) => s,
            _ => return fail("close_goal: 'status' must be 'achieved' or 'abandoned'"),
        };
        let summary = js::string(args, "summary").map_or("", js::trim);
        if summary.is_empty() {
            return fail("close_goal: 'summary' (string) is required: say what was achieved, or why it was dropped");
        }
        let res = self.call("DELETE", &self.session_path("/goal"), Some(&json!({ "status": status }))).await?;
        Ok(match js::field(&res, "goal").filter(|g| js::truthy(Some(g))) {
            Some(g) => format!("Goal «{}» closed as {}. Summary: {summary}", js::text(js::field(g, "content")), js::text(js::field(g, "status"))),
            None => format!("Goal closed as {status}. Summary: {summary}"),
        })
    }

    pub(crate) async fn set_goal(&self, args: &Value) -> Tool {
        let content = js::string(args, "content").map_or("", js::trim);
        if content.is_empty() {
            return fail("set_goal: 'content' (string) is required: the objective in one sentence");
        }
        let res = self.call("PUT", &self.session_path("/goal"), Some(&json!({ "content": content }))).await?;
        Ok(match js::field(&res, "goal").filter(|g| js::truthy(Some(g))) {
            Some(g) => format!(
                "Goal set (id={}): {}. It is shown above the chat and re-injected in your context every turn. Keep the plan visible with update_goal_steps.",
                js::text(js::field(g, "id")),
                js::text(js::field(g, "content"))
            ),
            None => format!("Goal set: {content}"),
        })
    }

    pub(crate) async fn update_goal_steps(&self, args: &Value) -> Tool {
        let Some(raw) = js::array(args, "steps").filter(|s| !s.is_empty()) else {
            return fail("update_goal_steps: 'steps' (non-empty array) is required: send the WHOLE list, with the status of each step");
        };
        let mut steps = Vec::new();
        for s in raw {
            if s.is_null() {
                // `o?.content` of a null step is undefined: an empty step.
                continue;
            }
            let wrapped;
            let o = if s.is_string() {
                wrapped = json!({ "content": s });
                &wrapped
            } else {
                s
            };
            let content = js::some(o, "content").map_or_else(String::new, |c| js::text(Some(c)));
            let content = js::trim(&content).to_string();
            let status = js::string(o, "status").unwrap_or("pending");
            if !STEP_STATUSES.contains(&status) {
                return fail(format!("update_goal_steps: unknown status '{status}': use pending, in_progress or completed"));
            }
            if !content.is_empty() {
                steps.push(json!({ "content": content, "status": status }));
            }
        }
        if steps.is_empty() {
            return fail("update_goal_steps: every step was empty");
        }
        let res = self.call("PUT", &self.session_path("/goal/steps"), Some(&json!({ "steps": steps }))).await?;
        let saved = js::field(&res, "goal").and_then(|g| js::array(g, "steps")).unwrap_or(&steps);
        let done = saved.iter().filter(|s| js::string(s, "status") == Some("completed")).count();
        let doing = saved.iter().find(|s| js::string(s, "status") == Some("in_progress"));
        let now = doing.map_or_else(String::new, |s| format!(", now: {}", js::text(js::field(s, "content"))));
        Ok(format!("Plan updated: {done}/{} done{now}.", saved.len()))
    }

    /// `assertImagesExist`.
    pub(crate) fn images_exist(&self, tool: &str, questions: &Value) -> Tool<()> {
        for reference in self.ports.question_image_refs(questions) {
            if !std::path::Path::new(&self.ports.ask_image_path(&reference)).exists() {
                return fail(format!("{tool}: image not found: {reference}. Write the file first (an absolute path to an existing image) and ask again"));
            }
        }
        Ok(())
    }

    /// `assertPicturesAttached`. `[]` in the field says there is nothing to see.
    pub(crate) fn pictures_attached(&self, tool: &str, field: &str, texts: &[Value], attached: usize, declared: Option<&Value>) -> Tool<()> {
        if attached > 0 || declared.and_then(Value::as_array).is_some_and(Vec::is_empty) || !self.ports.talks_about_pictures(texts) {
            return Ok(());
        }
        fail(format!("{tool}: the question speaks of photos or screenshots but carries none. Attach the files in '{field}' of the question itself (not in an earlier message); if there is nothing to look at, pass {field}: []"))
    }

    pub(crate) async fn ask_open_question(&self, args: &Value) -> Tool {
        let question = js::string(args, "question").map_or("", js::trim);
        if question.is_empty() {
            return fail("ask_open_question: 'question' (string) is required");
        }
        let images = self.ports.clean_image_refs(js::field(args, "images"));
        let option_images: Vec<Option<String>> = js::array(args, "options")
            .map(|a| a.iter().map(|o| self.ports.clean_image_ref(js::field(o, "image"))).collect())
            .unwrap_or_default();
        let options: Vec<Value> = option_images.iter().map(|i| i.as_ref().map_or_else(|| json!({}), |i| json!({ "image": i }))).collect();
        self.images_exist("ask_open_question", &json!([{ "images": images, "options": options }]))?;
        let attached = images.len() + option_images.iter().flatten().count();
        self.pictures_attached("ask_open_question", "images", &question_texts(args), attached, js::field(args, "images"))?;
        let mut body = json!({ "question": question });
        if !images.is_empty() {
            body["images"] = json!(images);
        }
        if let Some(class) = js::field(args, "class") {
            body["class"] = class.clone();
        }
        for key in ["options", "short", "yes"] {
            if let Some(value) = js::field(args, key) {
                body[key] = value.clone();
            }
        }
        let res = self.call("POST", &self.session_path("/open-questions"), Some(&body)).await?;
        let id = js::text(js::field(&res, "question").and_then(|q| js::field(q, "id")));
        Ok(format!("Question pinned above the chat (id={id}). Your turn is NOT blocked: keep working. The person's answer arrives later as a normal message. Withdraw it with withdraw_open_question if it stops being needed."))
    }

    pub(crate) async fn withdraw_open_question(&self, args: &Value) -> Tool {
        let id = js::string(args, "id").map_or("", js::trim);
        if id.is_empty() {
            return fail("withdraw_open_question: 'id' (string) is required");
        }
        self.call("DELETE", &self.session_path(&format!("/open-questions/{}", js::encode(id))), None).await?;
        Ok(format!("Question {id} withdrawn."))
    }
}

/// `questionTexts`: the strings a picture could be spoken of in. A missing one
/// travels as `null`.
pub fn question_texts(q: &Value) -> Vec<Value> {
    let of = |v: &Value, k: &str| js::field(v, k).cloned().unwrap_or(Value::Null);
    let mut texts = vec![of(q, "question"), of(q, "header")];
    for o in js::array(q, "options").into_iter().flatten() {
        if o.is_string() {
            texts.push(o.clone());
        } else {
            texts.push(of(o, "label"));
            texts.push(of(o, "description"));
        }
    }
    texts
}
