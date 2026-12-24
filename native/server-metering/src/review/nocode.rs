//! A card in review with no branch and no commit: closed only on proof written
//! in its thread (`server/services/scheduled-review-nocode.ts`).

use serde::{Deserialize, Serialize};

use super::js::{self, pattern};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Agent,
    Person,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadLine {
    pub role: Role,
    pub content: String,
    #[serde(default)]
    pub at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
#[derive(Default)]
pub struct NoCodeInput {
    pub title: String,
    pub description: String,
    pub human_ask: String,
    pub thread: Vec<ThreadLine>,
    pub review_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum NoCodeDecision {
    Close { proof: String },
    Person {
        why: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        ask: Option<String>,
    },
    Agent { why: String },
}

const B: &str = r"(?-u:\b)";
const W: &str = r"(?-u:\w)";

pattern!(MONEY_WORDS, format!(
    r"(?i)((€|\$|£)[{s}]?[0-9]|[0-9][{s}]?(€|£)|{B}(euro|eur|usd|soldi|prezz[oi]|fattur{W}*|pagament{W}*|pagare|abbonament{W}*|rimbors{W}*|bonific{W}*|stipend{W}*|invoice|billing|refund|payment|subscription|salary|stripe){B})",
    s = js::SPACE
));
pattern!(PEOPLE_WORDS, format!(
    r"(?i){B}(client[ei]|candidat{W}*|dipendent{W}*|destinatar{W}*|whatsapp|telefon{W}*|gdpr|dati personali|customers?|employees?|candidates?|recipients?|personal data){B}"
));
pattern!(STRONG_DESCRIPTION, format!(
    r"(?i)((€|\$|£)[{s}]?[0-9]|[0-9][{s}]?(€|£)|{B}(iban|gdpr|dati personali|personal data|fattur{W}*|invoice){B})",
    s = js::SPACE
));
pattern!(STRONG_PEOPLE, "(?i)iban|gdpr|dati personali|personal data");

/// Does the card's own text touch money or real people?
pub fn touches_people_or_money(title: &str, description: &str, human_ask: &str) -> Option<&'static str> {
    let head = format!("{title}\n{human_ask}");
    let head = js::ascii_fold_safe(&head);
    if MONEY_WORDS.is_match(&head) {
        return Some("money");
    }
    if PEOPLE_WORDS.is_match(&head) {
        return Some("people");
    }
    let description = js::ascii_fold_safe(description);
    let strong = STRONG_DESCRIPTION.find(&description)?;
    Some(if STRONG_PEOPLE.is_match(strong.as_str()) { "people" } else { "money" })
}

pattern!(SHA, format!("{B}[0-9a-f]{{7,40}}{B}"));
pattern!(COMMIT_CONTEXT, format!("(?i){B}(commit|sha|merge|main|origin|landed|unit[oa]){B}"));
pattern!(EXIT_ZERO, format!(
    r"(?i)`[^`]+`[^\n]*{B}exit(?: code)?[{s}]*[:=]?[{s}]*0{B}|{B}exit(?: code)?[{s}]*[:=]?[{s}]*0{B}[^\n]*`[^`]+`",
    s = js::SPACE
));
// The only one of the three with no `/i`.
pattern!(CI_LINK, format!(
    r"{B}https://github\.com/[0-9A-Za-z_.-]+/[0-9A-Za-z_.-]+/(?:pull/[0-9]+|actions/runs/[0-9]+|commit/[0-9a-f]{{7,40}})"
));

/// A whole word of seven to forty hex digits holding both a digit and a letter.
fn has_commit_id(line: &str) -> bool {
    SHA.find_iter(line).any(|m| m.as_str().bytes().any(|b| b.is_ascii_digit()) && m.as_str().bytes().any(|b| b.is_ascii_alphabetic()))
}

/// `content.split(/\r?\n/)`.
pub(super) fn lines(content: &str) -> impl Iterator<Item = &str> {
    content.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line))
}

/// The first line of an agent's words that carries proof.
pub fn proof_line(content: &str) -> Option<String> {
    lines(content).map(js::trim).filter(|line| !line.is_empty()).find_map(|line| {
        let folded = js::ascii_fold_safe(line);
        let proof = EXIT_ZERO.is_match(&folded) || CI_LINK.is_match(line) || (has_commit_id(line) && COMMIT_CONTEXT.is_match(&folded));
        proof.then(|| js::head(line, 200).into_owned())
    })
}

fn time(at: &Option<String>) -> Option<i64> {
    at.as_deref().filter(|s| !s.is_empty()).and_then(js::date_parse)
}

/// Did a person write after the card entered review?
pub fn person_spoke_after_delivery(thread: &[ThreadLine], review_at: Option<&str>) -> bool {
    if let Some(since) = review_at.filter(|s| !s.is_empty()).and_then(js::date_parse) {
        return thread.iter().any(|c| c.role == Role::Person && time(&c.at).is_some_and(|at| at >= since));
    }
    let last_agent = thread.iter().rposition(|c| c.role == Role::Agent);
    thread.iter().enumerate().any(|(i, c)| c.role == Role::Person && last_agent.is_none_or(|last| i > last))
}

pattern!(QUESTION_FENCE, format!("```question{B}"));
pattern!(QUESTION_BLOCK, format!(r"```question{B}[{s}]*((?s:.)*?)```", s = js::SPACE));

pub fn judge_no_code(input: &NoCodeInput) -> NoCodeDecision {
    let person = |why: &str, ask: Option<String>| NoCodeDecision::Person { why: why.to_string(), ask };
    if let Some(touched) = touches_people_or_money(&input.title, &input.description, &input.human_ask) {
        return person(&format!("the card's words touch {}", if touched == "money" { "money" } else { "real people" }), None);
    }
    if person_spoke_after_delivery(&input.thread, input.review_at.as_deref()) {
        return person("a person wrote on the card after the delivery", None);
    }
    let ask = js::trim(&input.human_ask);
    if !ask.is_empty() {
        return person("the card carries a question", Some(ask.to_string()));
    }
    let last_spoken = input.thread.iter().rev().find(|c| c.role != Role::Other);
    if let Some(last) = last_spoken.filter(|c| c.role == Role::Agent && QUESTION_FENCE.is_match(&c.content)) {
        let block = QUESTION_BLOCK.captures(&last.content).and_then(|c| c.get(1)).map(|m| js::trim(m.as_str())).filter(|b| !b.is_empty());
        return person("the agent's last word is a question", block.map(|b| js::head(b, 1500).into_owned()));
    }
    match input.thread.iter().rev().filter(|c| c.role == Role::Agent).take(3).find_map(|c| proof_line(&c.content)) {
        Some(proof) => NoCodeDecision::Close { proof },
        None => NoCodeDecision::Agent { why: "no proof in the agent's words: no commit, link, command output or file reference".to_string() },
    }
}
