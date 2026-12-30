//! Dry replay of the scheduled review on cards that already went through review
//! (`server/services/scheduled-review-replay.ts`): fake, deterministic doors.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::js;
use super::nocode::{touches_people_or_money, ThreadLine};
use super::pass::{review_scheduled, ChecksState, InspectionReport, OutcomeRecord, ScheduledReviewCard, ScheduledReviewOutcome, SenseOptions, SenseVerdict};
use super::ports::{BranchRest, OnMain, ReviewDoors, ReviewPolicy};
use super::sense::thread_lines_of;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplayCard {
    pub id: String,
    pub project_id: String,
    pub text: String,
    pub description: String,
    pub human_ask: String,
    pub human_ask_class: Option<String>,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub checks_state: Option<ChecksState>,
    pub checks_commit: Option<String>,
    pub has_bar_rows: bool,
    pub review_at: String,
    pub diff_lines: f64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplayComment {
    pub author: Option<String>,
    pub content: String,
    pub kind: Option<String>,
    pub created_at: Option<String>,
    pub quiet: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReplayInput {
    pub card: ReplayCard,
    pub comments: Vec<ReplayComment>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayRow {
    pub id: String,
    pub outcome: ScheduledReviewOutcome,
    pub reason: String,
    pub person_spoke: bool,
    pub person_spoke_later: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayReport {
    pub rows: Vec<ReplayRow>,
    pub skipped: usize,
    pub counts: Map<String, Value>,
    pub person_share: f64,
    #[serde(rename = "unsafe")]
    pub unsafe_rows: Vec<ReplayRow>,
    pub late: Vec<ReplayRow>,
}

const LINES_PER_PIECE: f64 = 1000.0;
pub const MAX_PERSON_SHARE: f64 = 0.15;

fn some(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

pub fn replay_eligible(c: &ReplayCard) -> bool {
    match (some(&c.delivery_branch), some(&c.delivery_commit)) {
        (None, None) => true,
        (Some(_), Some(commit)) => match c.checks_state {
            Some(ChecksState::Pass) => some(&c.checks_commit).is_some_and(|checked| js::head(checked, 7) == js::head(commit, 7)),
            None | Some(ChecksState::Unknown) => !c.has_bar_rows,
            _ => false,
        },
        _ => false,
    }
}

struct Simulated<'a, P: ReviewPolicy + ?Sized> {
    card: &'a ReplayCard,
    comments: &'a [ReplayComment],
    covers: &'a [String],
    policy: &'a P,
    recorded: Vec<OutcomeRecord>,
}

impl<P: ReviewPolicy + ?Sized> Simulated<'_, P> {
    fn guarded(&self) -> bool {
        !self.policy.person_spoke_since_review(Some(&self.card.review_at), self.comments)
    }
}

impl<P: ReviewPolicy + ?Sized> ReviewDoors for Simulated<'_, P> {
    fn files(&mut self, _: &ScheduledReviewCard) -> Result<Option<Vec<String>>, String> {
        Ok(Some(Vec::new()))
    }
    fn person_paths(&mut self, _: &str) -> Vec<Value> {
        Vec::new()
    }
    fn inspect(&mut self, _: &ScheduledReviewCard, _: &[String], _: bool) -> Result<InspectionReport, String> {
        Ok(InspectionReport::Green { tested: Vec::new() })
    }
    fn false_main_claims(&mut self, _: &ScheduledReviewCard) -> Result<Option<Vec<String>>, String> {
        Ok(Some(Vec::new()))
    }
    fn on_main(&mut self, _: &ScheduledReviewCard) -> Result<Option<OnMain>, String> {
        Ok(Some(OnMain::No))
    }
    fn outside_main(&mut self, _: &ScheduledReviewCard) -> Result<BranchRest, String> {
        Ok(BranchRest::Nothing)
    }
    fn bounced_before(&mut self, _: &ScheduledReviewCard) -> Option<String> {
        None
    }
    // The reviewer model, replaced by a rule of the card's own words.
    fn sense(&mut self, _: &ScheduledReviewCard, _: &[String], o: Option<&SenseOptions>) -> Result<SenseVerdict, String> {
        if o.is_some_and(|o| some(&o.must_decide).is_some()) {
            return Ok(SenseVerdict::Ok { note: "simulated decision".into(), requests: Vec::new() });
        }
        let c = self.card;
        if let Some(class) = c.human_ask_class.as_deref().filter(|k| !k.is_empty() && self.policy.person_ask_classes().iter().any(|p| p == k)) {
            return Ok(SenseVerdict::Person { why: "the card's own question belongs to a person".into(), class: Some(class.to_string()) });
        }
        if let Some(touched) = touches_people_or_money(&c.text, &c.description, &c.human_ask) {
            return Ok(SenseVerdict::Person { why: format!("the card's words touch {touched}"), class: Some(touched.to_string()) });
        }
        if o.is_some_and(|o| o.technical_ask) {
            return Ok(SenseVerdict::Answer { text: "simulated technical answer".into() });
        }
        Ok(SenseVerdict::Ok { note: "simulated: nothing a person must judge".into(), requests: Vec::new() })
    }
    fn covers(&mut self, _: &str) -> Vec<String> {
        self.covers.to_vec()
    }
    fn diff_chunks(&mut self, _: &ScheduledReviewCard) -> Result<Option<u32>, String> {
        Ok(Some((self.card.diff_lines / LINES_PER_PIECE).ceil().max(1.0) as u32))
    }
    fn reads_threads(&self) -> bool {
        true
    }
    fn thread(&mut self, _: &ScheduledReviewCard) -> Result<Option<Vec<ThreadLine>>, String> {
        Ok(Some(thread_lines_of(self.comments, self.policy)))
    }
    fn record(&mut self, entry: OutcomeRecord) -> Result<(), String> {
        self.recorded.push(entry);
        Ok(())
    }
    fn turn_is_live(&mut self, _: &ScheduledReviewCard) -> bool {
        false
    }
    fn bounce(&mut self, _: &ScheduledReviewCard, _: &str) -> bool {
        true
    }
    fn answer(&mut self, _: &ScheduledReviewCard, _: &str) -> bool {
        true
    }
    fn clear(&mut self, _: &ScheduledReviewCard, _: &str) {}
    fn land(&mut self, _: &ScheduledReviewCard) -> bool {
        self.guarded()
    }
    fn close(&mut self, _: &ScheduledReviewCard, _: &str) -> bool {
        self.guarded()
    }
    fn close_with_proof(&mut self, _: &ScheduledReviewCard, _: &str) -> bool {
        self.guarded()
    }
    fn stamp(&mut self, _: &ScheduledReviewCard, _: &str) {}
}

#[derive(Debug, Clone, Default)]
pub struct ReplayOptions {
    pub covers: Vec<String>,
    pub now_ms: i64,
    pub pass_after_minutes: Option<f64>,
}

pub fn replay_scheduled_review(inputs: &[ReplayInput], opts: &ReplayOptions, policy: &(impl ReviewPolicy + ?Sized)) -> ReplayReport {
    let mut rows: Vec<ReplayRow> = Vec::new();
    let mut skipped = 0;
    for ReplayInput { card: c, comments: all } in inputs {
        // What the pass would have read: nothing written after its own hour.
        let pass_at = opts.pass_after_minutes.and_then(|m| js::date_parse(&c.review_at).map(|at| at as f64 + m * 60_000.0));
        let comments: Vec<ReplayComment> = all
            .iter()
            .filter(|m| match (some(&m.created_at), pass_at) {
                (Some(created), Some(pass_at)) => js::date_parse(created).is_some_and(|at| at as f64 <= pass_at),
                _ => true,
            })
            .cloned()
            .collect();
        let spoke_later = policy.person_spoke_since_review(Some(&c.review_at), all);
        let card = ScheduledReviewCard {
            id: c.id.clone(),
            project_id: c.project_id.clone(),
            status: "review".into(),
            human_ask: (!c.human_ask.is_empty()).then(|| c.human_ask.clone()),
            human_ask_class: c.human_ask_class.clone(),
            delivery_branch: c.delivery_branch.clone(),
            delivery_commit: c.delivery_commit.clone(),
            checks_state: c.checks_state,
            checks_commit: c.checks_commit.clone(),
            review_at: Some(c.review_at.clone()),
            title: Some(c.text.clone()),
            description: Some(c.description.clone()),
            board_has_bar: Some(c.has_bar_rows || c.checks_state == Some(ChecksState::Pass)),
            ..Default::default()
        };
        let mut doors = Simulated { card: c, comments: &comments, covers: &opts.covers, policy, recorded: Vec::new() };
        let outcome = review_scheduled(&card, &mut doors, policy, opts.now_ms);
        if outcome == ScheduledReviewOutcome::Skipped {
            skipped += 1;
            continue;
        }
        let reason = doors.recorded.first().map(|r| r.reason.clone()).unwrap_or_default();
        rows.push(ReplayRow {
            id: c.id.clone(),
            outcome,
            reason,
            person_spoke: policy.person_spoke_since_review(Some(&c.review_at), &comments),
            person_spoke_later: spoke_later,
        });
    }
    let mut counts = Map::new();
    for row in &rows {
        let count = counts.get(row.outcome.as_str()).and_then(Value::as_u64).unwrap_or(0);
        counts.insert(row.outcome.as_str().to_string(), Value::from(count + 1));
    }
    let persons = counts.get("person").and_then(Value::as_u64).unwrap_or(0);
    let person_share = if rows.is_empty() { 0.0 } else { persons as f64 / rows.len() as f64 };
    let acted = |r: &ReplayRow| matches!(r.outcome, ScheduledReviewOutcome::Landed | ScheduledReviewOutcome::Closed);
    let unsafe_rows = rows.iter().filter(|r| r.person_spoke && acted(r)).cloned().collect();
    let late = rows.iter().filter(|r| !r.person_spoke && r.person_spoke_later && acted(r)).cloned().collect();
    ReplayReport { rows, skipped, counts, person_share, unsafe_rows, late }
}
