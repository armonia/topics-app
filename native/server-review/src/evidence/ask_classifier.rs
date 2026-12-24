//! Who answers the question a review card waits on: the agent that asked, for a
//! technical choice, or a person. Everything unclear stays with the person.

use serde::Serialize;

use super::text::{group, is_match, js_regexes, slice, trim};
use crate::ports::evidence::{AskClasses, CompletionOptions, ModelRunner, PortResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AskOwner {
    Agent,
    Person,
}

/// First words of the note the agent receives; the sweep counts them to stop a loop.
pub const TECHNICAL_ASK_NOTE: &str = "Decidi tu, con la consigliata";

/// How many times a card is sent back for the same kind of question before a person gets it.
pub const MAX_TECHNICAL_BOUNCES: u32 = 2;

js_regexes! {
    AGENT_ANSWER = r"^\W*agent\b", "i";
    QUESTION_BLOCK = r"```question\b\s*([\s\S]*?)```", "";
}

pub fn build_classify_prompt(question: &str) -> String {
    [
        "An agent working a task board card left this question for a person. Decide who must answer it.",
        "Answer with ONE word on the first line: PERSON or AGENT.",
        "- PERSON only when it concerns: spending money, anything made public, real people's data or contacting real people (refund, an email to a customer or supplier), a login or credential, something the person must look at and judge (a logo, a design, a text's tone), anything irreversible, or security.",
        "- AGENT for every technical choice an engineer decides alone: approach, design, order of work, tooling, whether to translate with AI or by hand, whether a card is a duplicate, whether to run a test now or on another card.",
        "",
        "Question:",
        &slice(question, 1500),
    ]
    .join("\n")
}

/// The verdict of one answer; anything but a clear AGENT is the person's.
pub fn parse_owner(answer: &str) -> AskOwner {
    if is_match(&AGENT_ANSWER, trim(answer)) { AskOwner::Agent } else { AskOwner::Person }
}

async fn ask_cheap_model(models: &impl ModelRunner, prompt: &str) -> PortResult<String> {
    let provider = models.connected_provider()?.ok_or("no model connected")?;
    let options = CompletionOptions {
        timeout_ms: 60_000,
        isolated: true,
        purpose: Some("review-ask-classifier".into()),
        model: models.cheap_model(&provider).filter(|m| !m.is_empty()),
        reasoning_effort: None,
    };
    Ok(models.complete(&provider, prompt, &options).await?.unwrap_or_default())
}

/// A declared class decides without a model call; only a question with no class
/// is read. A question the server wrote itself always stays with a person.
pub async fn classify_ask(classes: &(impl AskClasses + Sync), models: &impl ModelRunner, question: &str, ask_class: Option<&str>) -> AskOwner {
    let question = trim(question);
    if question.is_empty() {
        return AskOwner::Person;
    }
    if let Some(class) = classes.parse(ask_class) {
        if class == classes.system_class() {
            return AskOwner::Person;
        }
        match classes.needs_person(&class) {
            Some(true) => return AskOwner::Person,
            Some(false) => return AskOwner::Agent,
            None => {}
        }
    }
    match ask_cheap_model(models, &build_classify_prompt(question)).await {
        Ok(answer) => parse_owner(&answer),
        Err(_) => AskOwner::Person,
    }
}

/// The note that sends a technical question back to the agent that asked it.
pub fn technical_ask_note(question: &str) -> String {
    format!(
        "{TECHNICAL_ASK_NOTE}: la tua domanda è una scelta tecnica, non serve una persona. Scegli l'opzione che consigli, applicala, scrivi nel thread cosa hai deciso e perché, poi rimetti in review senza domande. La domanda era: {}",
        slice(trim(question), 400)
    )
}

/// May the sweep judge this question at all? Only when the server proved an agent wrote it.
pub fn ask_is_agents_own(human_ask: Option<&str>, human_ask_by: Option<&str>) -> bool {
    trim(human_ask.unwrap_or_default()).is_empty() || human_ask_by == Some("agent")
}

/// The question a review card waits on: its own field, else the block of the
/// agent's last word. A block of board actions only is a delivery, not a question.
pub fn open_question_of(classes: &impl AskClasses, human_ask: Option<&str>, last_agent_comment: Option<&str>) -> String {
    let field = trim(human_ask.unwrap_or_default());
    if !field.is_empty() {
        return field.to_owned();
    }
    let comment = last_agent_comment.unwrap_or_default();
    let block = QUESTION_BLOCK.find(comment).and_then(|m| group(&m, comment, 1).map(trim)).unwrap_or_default();
    if block.is_empty() || classes.block_asks_person(comment) == Some(false) {
        return String::new();
    }
    block.to_owned()
}
