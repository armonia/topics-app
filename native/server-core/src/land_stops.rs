//! Why a card in review does not land by itself (`shared/land-stops.ts`): one
//! list, read by the automatic land and by the place the card shows.
//!
//! Pure. What needs the thread's own rules (who spoke, is it a question) is read
//! by the caller and handed over in [`LandReadings`].

use serde::{Deserialize, Serialize};

use crate::step_owners::StepOwners;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CardLabel {
    pub label: String,
}

/// One row of the bar.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CardCheck {
    pub ok: bool,
    pub cmd: Option<String>,
    /// It measured nothing.
    pub skipped: Option<bool>,
}

/// What the verdict reads off a card, and nothing else.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoLandCard {
    pub status: String,
    pub archived: Option<bool>,
    pub labels: Vec<CardLabel>,
    /// `yes` and `no` replace the board's switch, and only that.
    pub auto_merge_intent: Option<String>,
    /// A person took the card.
    pub held: Option<bool>,
    /// The owners in force on the card.
    pub owners: Option<StepOwners>,
    /// The commit a person cleared, when the review is theirs.
    pub person_review_ok: Option<String>,
    /// The AI resolved a conflict and a person is asked before the land.
    pub conflict_asked: Option<bool>,
    pub checks_state: Option<String>,
    pub checks_commit: Option<String>,
    pub checks: Option<Vec<CardCheck>>,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub human_ask: Option<String>,
    /// What its agent asked while it worked and nobody answered yet: the answer can change the work.
    pub open_questions: Option<Vec<serde_json::Value>>,
    pub description: Option<String>,
    pub human_ask_class: Option<String>,
    pub dispatch_error: Option<String>,
    pub review_at: Option<String>,
    pub subtask_count: Option<i64>,
    pub subtask_done_count: Option<i64>,
}

impl AutoLandCard {
    pub(crate) fn is_visible(&self) -> bool {
        self.labels.iter().any(|l| l.label == "visibile") // allow-italian: the label's own name
    }
    pub(crate) fn has_branch(&self) -> bool {
        self.delivery_branch.as_deref().is_some_and(|b| !b.is_empty())
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoLandBoard {
    pub auto_merge: bool,
    /// How many commands the board's bar declares.
    pub declared_checks: usize,
    /// The scheduled review must clear every commit that lands alone.
    pub scheduled_review: Option<bool>,
    /// An automatic merge needs a reviewer that is not the author, on the commit that lands.
    pub require_verdict: bool,
}

/// The reason for a bar that measured another commit than the delivered one: the
/// lander matches on it to say so on the card.
pub const STALE_CHECKS_REASON: &str = "the bar measured another commit than the delivered one";

pub const SCHEDULED_REVIEW_PREFIX: &str = "scheduled-review:";

/// The bar row the scheduled review writes for the commit it cleared: its first
/// 8 UTF-16 units, as JavaScript cuts them.
pub fn scheduled_review_cmd(commit: &str) -> String {
    let head = String::from_utf16_lossy(&commit.encode_utf16().take(8).collect::<Vec<_>>());
    format!("{SCHEDULED_REVIEW_PREFIX}{}", head.to_lowercase())
}

/// Start of the question the bounce cap writes; the counter that follows it changes.
pub const BOUNCE_ASK_MARKER: &str = " \u{2014} Questa card è già tornata in lavoro"; // allow-italian: the line is data

/// The line the bounce cap adds to a description.
pub fn is_bounce_ask_line(line: &str) -> bool {
    line.starts_with("aspetta: ") && line.contains(BOUNCE_ASK_MARKER) // allow-italian: the line is data
}

/// Is the card waiting for a person because the cap refused a send back?
pub fn is_held_by_bounce_cap(description: Option<&str>) -> bool {
    description.unwrap_or("").split('\n').any(is_bounce_ask_line)
}

/// `s?.trim() || null`, with the spaces of JavaScript.
pub(crate) fn filled(s: Option<&str>) -> Option<&str> {
    s.map(|s| s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))).filter(|s| !s.is_empty())
}

/// Two shas of the same commit, one possibly abbreviated (7 characters at least).
pub fn same_commit(a: Option<&str>, b: Option<&str>) -> bool {
    let x = a.unwrap_or("").trim().to_lowercase();
    let y = b.unwrap_or("").trim().to_lowercase();
    x.len() >= 7 && y.len() >= 7 && (x.starts_with(&y) || y.starts_with(&x))
}

/// In the order the land refuses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LandStop {
    NotInReview,
    Held,
    IntentOff,
    ApprovalAfterVerdict,
    ApprovalByPerson,
    WorkAsks,
    ConflictAsks,
    ReviewByPerson,
    BoardOff,
    NoBar,
    VisibleOrRed,
    DelegatedRed,
    NotInvisible,
    BarIncomplete,
    NoCiRow,
    NoDelivery,
    NoReviewRow,
    StaleChecks,
    NoVerdict,
    AsksPerson,
    BounceCap,
    WaitsOnOwner,
    RunError,
    PersonSpoke,
    AgentAsks,
    OpenSteps,
}

impl LandStop {
    /// The sentence of the log.
    pub fn reason(self) -> &'static str {
        match self {
            Self::NotInReview => "the card is not in review",
            Self::Held => "a person took the card",
            Self::IntentOff => "the card's own auto-merge intent is off",
            Self::ApprovalAfterVerdict => "the approval asks a person after the AI's verdict",
            Self::ApprovalByPerson => "the approval is a person's",
            Self::WorkAsks => "the AI's work waits for a person's yes",
            Self::ConflictAsks => "the AI resolved a conflict and asks a person before landing",
            Self::ReviewByPerson => "the review is a person's and they have not cleared this commit",
            Self::BoardOff => "the board's automatic merge is off",
            Self::NoBar => "the board declares no bar",
            Self::VisibleOrRed => "the card is visible or its bar is not green",
            Self::DelegatedRed => "the bar is not green",
            Self::NotInvisible => "the card is not invisible with a green bar",
            Self::BarIncomplete => "the bar is not green in full",
            Self::NoCiRow => "the board has no green CI row of its own",
            Self::NoDelivery => "the delivery has no branch and commit of its own",
            Self::NoReviewRow => "the scheduled review has not cleared this commit",
            Self::StaleChecks => STALE_CHECKS_REASON,
            Self::NoVerdict => "no independent review has cleared this commit",
            Self::AsksPerson => "the card asks the person something",
            Self::BounceCap => "the bounce cap left the card waiting for a person",
            Self::WaitsOnOwner => "a waits line of the description leaves the card to a person",
            Self::RunError => "the run ended on an error: the delivery may be partial",
            Self::PersonSpoke => "a person wrote on the card after it entered review",
            Self::AgentAsks => "the agent's last word is a question",
            Self::OpenSteps => "the card still has open steps",
        }
    }
}

/// What the rules of the thread and of the labels say of a card.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LandReadings {
    /// Its labels and its bar let the card close with no person.
    pub closes_alone: bool,
    /// The bar has a green row that is CI evidence.
    pub own_ci: bool,
    pub asks_person: bool,
    pub bounce_cap: bool,
    /// A waits line of the description names an owner of this install.
    pub waits_on_owner: bool,
    pub person_spoke: bool,
    pub agent_asks: bool,
}

/// Every reason the card does not land by itself, first the one the land says.
/// `delegated`: an independent reviewer's ok stands in for the eyes of a person.
pub fn land_stops(card: &AutoLandCard, board: &AutoLandBoard, read: &LandReadings, delegated: bool) -> Vec<LandStop> {
    use LandStop::*;
    if card.status != "review" || card.archived == Some(true) {
        return vec![NotInReview];
    }
    let mut out = Vec::new();
    let mut stop = |when: bool, code: LandStop| {
        if when {
            out.push(code);
        }
    };
    let owner = |pick: fn(&StepOwners) -> &str| card.owners.as_ref().map(pick);
    let intent = card.auto_merge_intent.as_deref().unwrap_or("board");
    let commit = card.delivery_commit.as_deref().filter(|c| !c.is_empty());
    let person_reviewed = card.person_review_ok.as_deref().is_some_and(|ok| !ok.is_empty() && same_commit(Some(ok), commit));
    let review_is_persons = owner(|o| &o.review) == Some("person");
    stop(card.held == Some(true), Held);
    stop(intent == "no", IntentOff);
    stop(intent == "ai_ask" || owner(|o| &o.approval) == Some("ai_ask"), ApprovalAfterVerdict);
    stop(owner(|o| &o.approval) == Some("person"), ApprovalByPerson);
    stop(owner(|o| &o.work) == Some("ai_ask") || owner(|o| &o.review) == Some("ai_ask"), WorkAsks);
    stop(card.conflict_asked == Some(true), ConflictAsks);
    stop(review_is_persons && !person_reviewed, ReviewByPerson);
    stop(intent == "board" && !board.auto_merge, BoardOff);
    stop(board.declared_checks < 1, NoBar);

    let green = card.checks_state.as_deref() == Some("pass");
    let scheduled = board.scheduled_review == Some(true);
    if scheduled {
        stop((card.is_visible() && !delegated) || !green, VisibleOrRed);
    } else if delegated {
        stop(!green, DelegatedRed);
    } else {
        stop(!read.closes_alone, NotInvisible);
    }

    // In full: a row for every declared command, and every row green. The review's own row is not a declared one.
    let rows = card.checks.as_deref().unwrap_or_default();
    let declared = rows.iter().filter(|r| !r.cmd.as_deref().unwrap_or_default().starts_with(SCHEDULED_REVIEW_PREFIX)).count();
    stop(declared < board.declared_checks || !rows.iter().all(|r| r.ok), BarIncomplete);
    stop(intent == "yes" && !board.auto_merge && !read.own_ci, NoCiRow);

    let delivered = commit.filter(|_| card.has_branch());
    let cleared = delivered.map(scheduled_review_cmd);
    let reviewed = cleared.is_some() && rows.iter().any(|r| r.ok && r.cmd == cleared);
    stop(delivered.is_none(), NoDelivery);
    stop(scheduled && delivered.is_some() && !reviewed, NoReviewRow);
    stop(delivered.is_some() && !same_commit(card.checks_commit.as_deref(), delivered), StaleChecks);
    // Author and judge are never the same.
    stop(board.require_verdict && !delegated && !(review_is_persons && person_reviewed) && !reviewed, NoVerdict);
    stop(read.asks_person, AsksPerson);
    stop(read.bounce_cap, BounceCap);
    stop(read.waits_on_owner, WaitsOnOwner);
    stop(filled(card.dispatch_error.as_deref()).is_some(), RunError);
    stop(read.person_spoke, PersonSpoke);
    stop(read.agent_asks || card.open_questions.as_ref().is_some_and(|q| !q.is_empty()), AgentAsks);
    stop(card.subtask_count.unwrap_or(0) > card.subtask_done_count.unwrap_or(0), OpenSteps);
    out
}
