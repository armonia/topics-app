//! The scheduled review: what one pass decides about one card
//! (`server/services/scheduled-review.ts`). The messages are Italian because
//! they are the ones Bun sends to the agents, byte for byte.

use serde::{Deserialize, Serialize};
use topics_server_core::js::iso_time;

use super::js::{self, pattern};
use super::nocode::{judge_no_code, NoCodeDecision, NoCodeInput};
use super::ports::{BranchRest, OnMain, PrCi, ReviewDoors, ReviewPolicy};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChecksState {
    Running,
    Pass,
    Fail,
    Unknown,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ScheduledReviewCard {
    pub id: String,
    pub project_id: String,
    pub status: String,
    pub human_ask: Option<String>,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub checks_state: Option<ChecksState>,
    pub checks_commit: Option<String>,
    pub last_pass_at: Option<String>,
    pub review_at: Option<String>,
    pub sent_back_on_commit: bool,
    pub judged_commit: bool,
    pub human_ask_class: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub board_has_bar: Option<bool>,
    pub land_intent: Option<String>,
    pub stage: Option<String>,
}

fn some(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

/// A card with a land decided, or in the CI phase, has finished its review round.
pub fn in_ci_phase(card: &ScheduledReviewCard) -> bool {
    some(&card.land_intent).is_some() || card.stage.as_deref() == Some("ci")
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Chunk {
    pub index: u32,
    pub of: u32,
}

/// What one call of the reviewer model is asked beyond the plain judgement.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SenseOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chunk: Option<Chunk>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub must_decide: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub technical_ask: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub must_answer: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutcomeRecord {
    #[serde(rename = "taskId")]
    pub task_id: String,
    pub commit: Option<String>,
    pub outcome: ScheduledReviewOutcome,
    pub reason: String,
    pub at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TestFailure {
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum InspectionReport {
    Unmeasured { why: String },
    Conflict { files: Vec<String> },
    Red { failures: Vec<TestFailure> },
    Green { tested: Vec<String> },
}

/// The judgement of sense.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SenseVerdict {
    Ok {
        note: String,
        /// The list the chat check writes, one line per request (request-audit.ts).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        requests: Vec<String>,
    },
    Reject {
        why: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mark: Option<String>,
        /// The person's words of each request a reading found unanswered (request-audit.ts).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        missing: Vec<String>,
        /// The list the chat check writes with a rejection too.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        requests: Vec<String>,
    },
    Answer { text: String },
    Person {
        why: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        class: Option<String>,
    },
    Unmeasured { why: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScheduledReviewOutcome {
    Skipped,
    Bounced,
    Answered,
    Landed,
    Held,
    Unmeasured,
    Person,
    Closed,
}

impl ScheduledReviewOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Skipped => "skipped",
            Self::Bounced => "bounced",
            Self::Answered => "answered",
            Self::Landed => "landed",
            Self::Held => "held",
            Self::Unmeasured => "unmeasured",
            Self::Person => "person",
            Self::Closed => "closed",
        }
    }
}

/// A reviewer's note or reason lists every request of the card: this is how much of it is kept.
pub const MAX_SENSE_TEXT: usize = 4_000;

// Last line of a send-back the sense reviewer wrote: which PR body it had read.
pattern!(pub(super) PR_MARK, r"\[pr:([0-9a-f]{12}|unread)\]");

/// The most pieces a diff is cut in.
pub const MAX_DIFF_CHUNKS: u32 = 4;

fn short(commit: &str) -> std::borrow::Cow<'_, str> {
    js::head(commit, 8)
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DueOptions {
    pub immediate: bool,
    pub no_delivery: bool,
}

/// Is this card due for a pass at `now_ms`? Age and stamp only.
pub fn scheduled_review_due(card: &ScheduledReviewCard, now_ms: f64, every_minutes: f64, opts: DueOptions) -> bool {
    if every_minutes <= 0.0 || card.status != "review" || in_ci_phase(card) {
        return false;
    }
    let (branch, commit) = (some(&card.delivery_branch), some(&card.delivery_commit));
    if !(opts.no_delivery && branch.is_none() && commit.is_none()) && (branch.is_none() || commit.is_none()) {
        return false;
    }
    let every = every_minutes * 60_000.0;
    // Never stamped and a stamp that does not parse read the same: nothing to wait for.
    let since = |iso: &Option<String>| some(iso).and_then(js::date_parse).map(|at| now_ms - at as f64);
    if since(&card.last_pass_at).is_some_and(|age| age < every) {
        return false;
    }
    opts.immediate || !since(&card.review_at).is_some_and(|age| age < every / 2.0)
}

/// What the agent reads when the pass sends its card back. `None` for a report
/// that is not a red or a conflict.
pub fn scheduled_review_message(commit: &str, work: &str, report: &InspectionReport) -> Option<String> {
    let head = format!("Ripasso a orario su `{}`:", short(commit));
    match report {
        InspectionReport::Conflict { files } => Some(format!(
            "{head} il merge con {work} non è pulito, conflitto in {}. Rifai la base: `git fetch origin {work} && git rebase origin/{work}`, risolvi i conflitti e rimetti in review.",
            files.iter().take(5).cloned().collect::<Vec<_>>().join(", ")
        )),
        InspectionReport::Red { failures } => {
            let named: Vec<String> = failures
                .iter()
                .take(5)
                .map(|f| match f.test.as_deref().filter(|t| !t.is_empty()) {
                    Some(test) => format!("{} (test: {test})", f.file),
                    None => f.file.clone(),
                })
                .collect();
            Some(format!("{head} i test toccati dalla consegna sono rossi in {}. Correggi il codice o il test nel tuo ramo e rimetti in review.", named.join("; ")))
        }
        _ => None,
    }
}

pub fn redelivery_message(commit: &str, earlier: &str) -> String {
    let mark = PR_MARK.find(earlier).map(|m| m.as_str());
    let todo = if mark.is_some() { "Cambia il codice, o scrivi nella PR ciò che manca, prima di rimettere in review." } else { "Cambia il codice, non rimettere in review lo stesso commit." };
    let said = PR_MARK.replace(earlier, "");
    let message = format!("Ripasso a orario su `{}`: è lo stesso commit già rimandato, senza modifiche. Il rosso resta: {} {todo}", short(commit), js::trim(&said));
    match mark {
        Some(mark) => format!("{message}\n\n{mark}"),
        None => message,
    }
}

pub fn split_message(commit: &str, chunks: u32) -> String {
    let how = if chunks == 0 {
        "un singolo file supera da solo ciò che il revisore legge".to_string()
    } else {
        format!("servirebbero {chunks} pezzi di lettura, più del massimo di {MAX_DIFF_CHUNKS}")
    };
    format!("Ripasso a orario su `{}`: la consegna è troppo grande per essere giudicata ({how}). Spezzala in più consegne più piccole, una per ambito, e rimetti in review la prima.", short(commit))
}

pub fn no_proof_message() -> String {
    "Ripasso a orario: questa card non ha né ramo né commit e nel thread non c'è una prova di ciò che hai fatto. Scrivi la prova (un link, l'uscita di un comando, un riferimento a file e riga o un commit) e rimettila in review; se il lavoro richiede codice, consegnalo.".to_string()
}

use ScheduledReviewOutcome as Outcome;

struct Verdict(Outcome, String);

fn verdict(outcome: Outcome, reason: impl Into<String>) -> Verdict {
    Verdict(outcome, reason.into())
}

/// The write doors, each one re-reading the card first.
struct Guarded<'a, D: ReviewDoors + ?Sized>(&'a mut D);

impl<D: ReviewDoors + ?Sized> Guarded<'_, D> {
    fn bounce(&mut self, card: &ScheduledReviewCard, why: &str) -> bool {
        !self.0.decided_since(card) && self.0.bounce(card, why)
    }
    fn answer(&mut self, card: &ScheduledReviewCard, text: &str) -> bool {
        !self.0.decided_since(card) && self.0.answer(card, text)
    }
    fn clear(&mut self, card: &ScheduledReviewCard, note: &str) {
        if !self.0.decided_since(card) {
            self.0.clear(card, note);
        }
    }
    fn land(&mut self, card: &ScheduledReviewCard) -> bool {
        !self.0.decided_since(card) && self.0.land(card)
    }
    fn close(&mut self, card: &ScheduledReviewCard, proof: &str) -> bool {
        !self.0.decided_since(card) && self.0.close(card, proof)
    }
    fn close_with_proof(&mut self, card: &ScheduledReviewCard, proof: &str) -> bool {
        !self.0.decided_since(card) && self.0.close_with_proof(card, proof)
    }
}

impl<D: ReviewDoors + ?Sized> Guarded<'_, D> {
    /// The send-back of a delivery. Refused because the rounds are spent, the card is a
    /// person's and says why: staying silent would ask the model again at every pass,
    /// until one "ok" by chance landed it.
    fn send_back(&mut self, card: &ScheduledReviewCard, why: &str, reason: &str, refused: Verdict) -> Verdict {
        if self.bounce(card, why) {
            return verdict(Outcome::Bounced, reason);
        }
        if self.0.decided_since(card) || self.0.turn_is_live(card) || !self.0.rounds_spent(card) {
            return refused;
        }
        self.0.say_capped(card, reason);
        verdict(Outcome::Person, format!("{reason}; the send-back is exhausted"))
    }
}

/// One card's pass. The caller has already checked [`scheduled_review_due`].
pub fn review_scheduled(card: &ScheduledReviewCard, doors: &mut (impl ReviewDoors + ?Sized), policy: &(impl ReviewPolicy + ?Sized), now_ms: i64) -> ScheduledReviewOutcome {
    let mut guarded = Guarded(doors);
    let Verdict(outcome, reason) = if guarded.0.decided_since(card) { verdict(Outcome::Skipped, "") } else { pass_on_card(card, &mut guarded, policy, now_ms) };
    if outcome == Outcome::Skipped {
        return outcome;
    }
    let id = js::head(&card.id, 8);
    if let Some(commit) = some(&card.delivery_commit) {
        guarded.0.log(&format!("[scheduled-review] {id} {} {}", short(commit), outcome.as_str()));
    }
    let entry = OutcomeRecord { task_id: card.id.clone(), commit: card.delivery_commit.clone(), outcome, reason: js::head(&reason, MAX_SENSE_TEXT).into_owned(), at: iso_time(now_ms) };
    if let Err(error) = guarded.0.record(entry) {
        guarded.0.log(&format!("[scheduled-review] {id} esito non registrato: {error}"));
    }
    outcome
}

enum Sensed {
    Verdict(SenseVerdict),
    Split(u32),
}

/// The trimmed question, when there is one that is not just "do you approve?".
fn open_question<'a>(card: &'a ScheduledReviewCard, policy: &(impl ReviewPolicy + ?Sized)) -> Option<&'a str> {
    let ask = js::trim(card.human_ask.as_deref().unwrap_or(""));
    (!ask.is_empty() && !policy.asks_only_approval(ask)).then_some(ask)
}

/// The sense review of a board that covers classes.
fn sense_covered<D: ReviewDoors + ?Sized>(
    card: &ScheduledReviewCard,
    files: &[String],
    doors: &mut D,
    policy: &(impl ReviewPolicy + ?Sized),
    covered: &[String],
) -> Result<Sensed, String> {
    let decide = policy.effective_reviewer_covers(covered);
    let class = card.human_ask_class.as_deref().unwrap_or("");
    let technical = open_question(card, policy).is_some() && (class.is_empty() || class == "technical" || decide.iter().any(|c| c == class));
    let chunks = doors.diff_chunks(card).ok().flatten().unwrap_or(1);
    if chunks == 0 || chunks > MAX_DIFF_CHUNKS {
        return Ok(Sensed::Split(chunks));
    }
    let mut one = |options: SenseOptions| -> Result<SenseVerdict, String> {
        let first = doors.sense(card, files, Some(&options))?;
        if let SenseVerdict::Person { class: Some(class), .. } = &first {
            if decide.contains(class) {
                return doors.sense(card, files, Some(&SenseOptions { must_decide: Some(class.clone()), ..options }));
            }
        }
        Ok(first)
    };
    let mut notes = Vec::new();
    for index in 1..=chunks {
        match one(SenseOptions { chunk: Some(Chunk { index, of: chunks }), technical_ask: technical, ..Default::default() })? {
            SenseVerdict::Ok { note, .. } => notes.push(note),
            other => return Ok(Sensed::Verdict(other)),
        }
    }
    if technical {
        let options = SenseOptions { chunk: Some(Chunk { index: 1, of: chunks }), technical_ask: true, must_answer: true, ..Default::default() };
        return Ok(Sensed::Verdict(match one(options)? {
            v @ (SenseVerdict::Answer { .. } | SenseVerdict::Reject { .. } | SenseVerdict::Unmeasured { .. }) => v,
            _ => SenseVerdict::Person { why: "a technical question the reviewer did not answer".into(), class: None },
        }));
    }
    let note = if chunks == 1 { notes.swap_remove(0) } else { js::head(&format!("giudicata in {chunks} pezzi: {}", notes.join("\n")), MAX_SENSE_TEXT).into_owned() };
    Ok(Sensed::Verdict(SenseVerdict::Ok { note, requests: Vec::new() }))
}

/// A card in review with no branch and no commit: closed only on the proof in its thread.
fn pass_no_delivery<D: ReviewDoors + ?Sized>(card: &ScheduledReviewCard, deps: &mut Guarded<D>, policy: &(impl ReviewPolicy + ?Sized), now_ms: i64) -> Verdict {
    if !deps.0.reads_threads() || deps.0.turn_is_live(card) {
        return verdict(Outcome::Skipped, "");
    }
    deps.0.stamp(card, &iso_time(now_ms));
    let Ok(Some(thread)) = deps.0.thread(card) else {
        return verdict(Outcome::Unmeasured, "the thread could not be read");
    };
    let decision = judge_no_code(&NoCodeInput {
        title: card.title.clone().unwrap_or_default(),
        description: card.description.clone().unwrap_or_default(),
        human_ask: card.human_ask.clone().unwrap_or_default(),
        thread,
        review_at: card.review_at.clone(),
    });
    match decision {
        NoCodeDecision::Person { why, ask } => {
            let class = card.human_ask_class.as_deref().unwrap_or("");
            let ask = ask.filter(|ask| {
                !ask.is_empty()
                    && !policy.asks_only_approval(ask)
                    && (class.is_empty() || class == "technical" || policy.effective_reviewer_covers(&deps.0.covers(&card.project_id)).iter().any(|c| c == class))
            });
            let Some(ask) = ask else { return verdict(Outcome::Person, why) };
            let asked = ScheduledReviewCard { human_ask: Some(ask), ..card.clone() };
            let options = SenseOptions { technical_ask: true, must_answer: true, ..Default::default() };
            match deps.0.sense(&asked, &[], Some(&options)).unwrap_or_else(|why| SenseVerdict::Unmeasured { why }) {
                SenseVerdict::Answer { text } => {
                    if deps.answer(card, &text) {
                        verdict(Outcome::Answered, "a technical question answered")
                    } else {
                        verdict(Outcome::Held, "the answer could not be sent")
                    }
                }
                SenseVerdict::Unmeasured { why } => verdict(Outcome::Unmeasured, why),
                SenseVerdict::Person { why: said, .. } => verdict(Outcome::Person, format!("{why}: {said}")),
                _ => verdict(Outcome::Person, why),
            }
        }
        NoCodeDecision::Agent { why } => {
            if deps.bounce(card, &no_proof_message()) {
                verdict(Outcome::Bounced, why)
            } else {
                verdict(Outcome::Person, format!("{why}; the send-back is exhausted"))
            }
        }
        NoCodeDecision::Close { proof } => {
            if deps.close_with_proof(card, &proof) {
                verdict(Outcome::Closed, proof)
            } else {
                verdict(Outcome::Held, "the close was refused")
            }
        }
    }
}

fn pass_on_card<D: ReviewDoors + ?Sized>(card: &ScheduledReviewCard, deps: &mut Guarded<D>, policy: &(impl ReviewPolicy + ?Sized), now_ms: i64) -> Verdict {
    let skipped = || verdict(Outcome::Skipped, "");
    let covered = deps.0.covers(&card.project_id);
    let Some(commit) = some(&card.delivery_commit) else {
        return if !covered.is_empty() && some(&card.delivery_branch).is_none() { pass_no_delivery(card, deps, policy, now_ms) } else { skipped() };
    };
    let no_bar = !covered.is_empty() && card.board_has_bar == Some(false) && matches!(card.checks_state, None | Some(ChecksState::Unknown));
    if !no_bar && (card.checks_state != Some(ChecksState::Pass) || !policy.same_commit(card.checks_commit.as_deref(), Some(commit))) {
        return skipped();
    }
    if deps.0.turn_is_live(card) || deps.0.left_at_cap(card) {
        return skipped();
    }
    // Stamped before it starts, whatever it ends in.
    deps.0.stamp(card, &iso_time(now_ms));
    let Ok(Some(files)) = deps.0.files(card) else {
        return verdict(Outcome::Unmeasured, "git could not list the delivery's files");
    };
    let extra = deps.0.person_paths(&card.project_id);
    if let Some(place) = files.iter().find_map(|f| policy.person_place(f, &extra)) {
        return verdict(Outcome::Person, format!("the delivery touches {place}"));
    }

    if let Some(earlier) = deps.0.bounced_before(card).filter(|e| !e.is_empty()) {
        return deps.send_back(card, &redelivery_message(commit, &earlier), "the same commit delivered again after a red", skipped());
    }

    if let Ok(Some(claims)) = deps.0.false_main_claims(card) {
        if !claims.is_empty() {
            let named = claims.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
            let work = deps.0.work_branch(card);
            let why = format!("Ripasso a orario su `{}`: dici che {named} è già su {work}, ma origin/{work} non ha quel commit. Consegna il lavoro invece di dichiararlo fatto.", short(commit));
            return deps.send_back(card, &why, "a claim of already on main that origin/main does not bear out", skipped());
        }
    }

    // `None` is "could not tell", never "no".
    let on_main = deps.0.on_main(card).ok().flatten();
    // Neither a green row nor a close on work main may not have any more.
    match on_main {
        Some(OnMain::Undone) => return verdict(Outcome::Person, "the delivered work was taken back from main"),
        Some(OnMain::Unclear) => return verdict(Outcome::Unmeasured, "git could not say whether the delivered work is still on main"),
        _ => {}
    }
    if on_main == Some(OnMain::Yes) && !card.sent_back_on_commit {
        if open_question(card, policy).is_some() {
            return verdict(Outcome::Person, "the card carries a question");
        }
        // The delivered commit on main is not the delivery: the same question about the whole branch the land asks.
        let outside = if card.delivery_branch.as_deref().is_some_and(|b| !b.is_empty()) { deps.0.outside_main(card).unwrap_or(BranchRest::Unknown) } else { BranchRest::Nothing };
        match outside {
            BranchRest::Unknown => return verdict(Outcome::Held, "git could not say whether the whole branch is on main"),
            BranchRest::Commit(sha) => return verdict(Outcome::Person, &format!("the branch also has commit {}, not on main", short(&sha))),
            BranchRest::Nothing => {}
        }
        deps.clear(card, "il commit consegnato è già contenuto in origin/main (git merge-base --is-ancestor)");
        let proof = format!("`{}` è già contenuto in origin/main (git merge-base --is-ancestor): niente da fondere", short(commit));
        return if deps.close(card, &proof) { verdict(Outcome::Landed, "already on origin/main") } else { verdict(Outcome::Held, "the close was refused") };
    }

    if card.judged_commit {
        if open_question(card, policy).is_some() {
            return verdict(Outcome::Person, "the card carries a question");
        }
        return if deps.land(card) { verdict(Outcome::Landed, "the land was asked again") } else { verdict(Outcome::Held, "the land verdict still refuses") };
    }

    let ci = deps.0.pr_ci(card);
    let unit_ran = matches!(ci, Some(PrCi::UnitRan));
    match ci {
        Some(PrCi::Red(name)) => {
            let message = format!("{}. The pull request CI is red on `{}`: check `{name}`.\n\nFix it on your branch, commit, push and put the card back in review.", "Rimandata dal ripasso a orario", short(commit)); // allow-italian: the mark the bounce cap counts
            return deps.send_back(card, &message, &format!("pull request CI red: {name}"), skipped());
        }
        Some(PrCi::Held(why)) => return verdict(Outcome::Held, format!("pull request CI: {why}")),
        Some(PrCi::UnitRan) | None => {}
    }

    let report = deps.0.inspect(card, &files, unit_ran).unwrap_or_else(|why| InspectionReport::Unmeasured { why });
    let id = js::head(&card.id, 8);
    match &report {
        InspectionReport::Unmeasured { why } => {
            deps.0.log(&format!("[scheduled-review] {id} non misurata: {why}"));
            return verdict(Outcome::Unmeasured, why.clone());
        }
        InspectionReport::Green { .. } => {}
        InspectionReport::Red { .. } | InspectionReport::Conflict { .. } => {
            let message = scheduled_review_message(commit, &deps.0.work_branch(card), &report).unwrap_or_default();
            let reason = if matches!(report, InspectionReport::Red { .. }) { "tests red" } else { "conflict with main" };
            return deps.send_back(card, &message, reason, skipped());
        }
    }

    let sensed = if covered.is_empty() {
        deps.0.sense(card, &files, None).map(Sensed::Verdict)
    } else {
        sense_covered(card, &files, deps.0, policy, &covered)
    };
    let sensed = sensed.unwrap_or_else(|why| Sensed::Verdict(SenseVerdict::Unmeasured { why }));
    let sense = match sensed {
        Sensed::Split(chunks) => {
            let held = verdict(Outcome::Held, "the delivery is too large and the send-back was refused");
            return deps.send_back(card, &split_message(commit, chunks), "the delivery is too large: sent back to be split", held);
        }
        Sensed::Verdict(v) => v,
    };
    let note = match sense {
        SenseVerdict::Unmeasured { why } => {
            deps.0.log(&format!("[scheduled-review] {id} senso non misurato: {why}"));
            return verdict(Outcome::Unmeasured, why);
        }
        SenseVerdict::Person { why, class } => {
            deps.0.log(&format!("[scheduled-review] {id} a una persona: {why}"));
            return verdict(Outcome::Person, match class.filter(|c| !c.is_empty()) {
                Some(class) => format!("{class}: {why}"),
                None => why,
            });
        }
        SenseVerdict::Reject { why, mark, .. } => {
            let mark = mark.map(|m| format!("\n\n{m}")).unwrap_or_default();
            let message = format!("Ripasso a orario su `{}`: {why}{mark}", short(commit));
            return deps.send_back(card, &message, &why, skipped());
        }
        SenseVerdict::Answer { text } => {
            return if deps.answer(card, &text) { verdict(Outcome::Answered, "a technical question answered") } else { skipped() };
        }
        SenseVerdict::Ok { note, .. } => note,
    };
    if open_question(card, policy).is_some() {
        return verdict(Outcome::Person, "the card carries a question");
    }
    deps.clear(card, &note);
    if deps.land(card) {
        verdict(Outcome::Landed, note)
    } else {
        verdict(Outcome::Held, "the land verdict refuses")
    }
}

#[cfg(test)]
mod work_branch_words {
    use super::*;

    /// @covers LAND-23
    #[test]
    fn the_pass_sends_a_conflict_back_naming_the_branch_the_repository_works_on() {
        let conflict = InspectionReport::Conflict { files: vec!["a.rs".into()] };
        let said = scheduled_review_message("abcdef1234", "trunk", &conflict).unwrap();
        assert!(said.contains("il merge con trunk non è pulito") && said.contains("git rebase origin/trunk") && !said.contains("main"), "{said}");
    }
}
