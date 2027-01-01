//! One card in review: its rows turned into the facts `decide_review` weighs, and
//! the decision turned into the payload's field (`review-facts.ts`).

use serde_json::{json, Map, Value};
use topics_server_core::land_stops::{is_held_by_bounce_cap, same_commit, AutoLandBoard, AutoLandCard, CardCheck, CardLabel, LandReadings};
use topics_server_core::review_place::{decide_review, Place, ReviewFacts};
use topics_server_shared::services::red_bounce::{red_bounce_verdict, RedBounceCard, RedBounceComment, RedBounceVerdict};
use topics_server_shared::shared::ask_class::parse_ask_class;
use topics_server_shared::shared::waits_on_person::waits_line;
use topics_server_shared::shared::workflow::{ask_needs_person, is_approval_only};

use super::core::*;
use super::review_facts::Around;
use super::review_words::{owners_of, person_spoke_since_review, reviewer_comes, sight_card, wait_of, ReviewPace, Word};
use super::thread_text::BoardWords;
use crate::api::TaskService;
use crate::ports::ReviewedCard;
use crate::pure::board_base::is_agent_working;
use crate::pure::board_contract::is_ci_evidence_check;
use crate::pure::board_questions::{parse_question_block, pending_question_comment, question_asks_human, ThreadRow};
use crate::pure::js_text;
use crate::pure::task_labels::who_closes;

/// The field, and the same answer in the older field's shape.
pub(crate) struct Reading {
    pub place: Value,
    pub wait: Option<Value>,
}

pub(super) struct BoardFacts {
    pub board: AutoLandBoard,
    pub minutes: i64,
    pub reconciler: bool,
    pub covers: bool,
    pub delegates: bool,
}

pub(super) struct Card<'a> {
    pub id: &'a str,
    pub project: &'a str,
    pub row: &'a Row,
    /// `description` and `checks_json`, read apart from the list.
    pub wide: &'a Row,
    pub thread: &'a [Word],
    /// The sessions of its running attempts.
    pub running: &'a [Option<String>],
}

/// Is a turn open on the card, by its own state or by one of its sessions?
fn turn_live(svc: &TaskService, card: &Card) -> bool {
    let live = |topic: Option<&str>| topic.filter(|t| !t.is_empty()).is_some_and(|t| svc.ports.session_live(&format!("topic:{}", js_text::head(t, 8))));
    let assigned = text(card.row, "assigned_topic_id");
    is_agent_working(text(card.row, "dispatch_state").as_deref())
        || live(assigned.as_deref())
        || card.running.iter().any(|topic| live(topic.as_deref().or(assigned.as_deref())))
}

/// Does a red bar go back to the work by itself?
fn red_goes_back(card: &Card, b: &BoardFacts, bar: &Value) -> bool {
    let r = card.row;
    let failed = bar.as_array().and_then(|rows| rows.iter().find(|c| c["ok"] != Value::Bool(true)));
    let red = RedBounceCard {
        status: "review".into(),
        archived: false,
        checks_state: text(r, "checks_state"),
        checks_commit: text(r, "checks_commit"),
        delivery_commit: text(r, "delivery_commit"),
        human_ask: text(r, "human_ask"),
        failed_check: failed.and_then(|c| c["name"].as_str()).map(String::from),
    };
    let rounds: Vec<RedBounceComment> = card
        .thread
        .iter()
        .map(|w| RedBounceComment { author: w.row.author.clone(), kind: w.row.kind.clone(), origin: w.origin.clone(), content: w.row.content.clone() })
        .collect();
    match red_bounce_verdict(&BoardWords, &red, &rounds, false, b.reconciler) {
        RedBounceVerdict::Bounce { .. } => true,
        RedBounceVerdict::Stay { exhausted, .. } => exhausted && b.covers,
    }
}

pub(super) fn place_of(svc: &TaskService, around: &Around, b: &BoardFacts, card: &Card, now: i64) -> Option<Reading> {
    let Card { id, row: r, thread, .. } = *card;
    let description = text(card.wide, "description");
    let bar = svc.ports.parse_checks_json(text(card.wide, "checks_json").as_deref());
    let labels: Vec<String> = around.labels.get(id).into_iter().flatten().filter_map(|l| l["label"].as_str().map(String::from)).collect();
    let nobody = json!({});
    let own = around.ownership.get(id).map_or(&nobody, |(own, _)| own);
    let intent = text(r, "auto_merge_intent");
    let owners = owners_of(own, intent.as_deref(), b.board.auto_merge);
    let commit = text(r, "delivery_commit");
    let on_delivery = |stamp: Option<&str>| same_commit(stamp, commit.as_deref());
    let checks_state = text(r, "checks_state");
    let human_ask = text(r, "human_ask");
    let class = text(r, "human_ask_class");
    let turn_live = turn_live(svc, card);
    let delegated = b.delegates && svc.ports.delegated_sight(&sight_card(r, description.as_deref(), thread));

    // The cap's own line is a waits line too: the cap says it better.
    let bounce_cap = is_held_by_bounce_cap(description.as_deref());
    let waits = if bounce_cap { None } else { waits_line(description.as_deref(), around.owner_names) };
    // A question its own delivery summary follows is still open; the board's land action and a bare «ok?» are the delivery.
    let said: Vec<ThreadRow> = thread.iter().map(|w| w.row.clone()).collect();
    let block_ask = pending_question_comment(&said)
        .and_then(|i| parse_question_block(&said[i].content))
        .filter(|q| question_asks_human(Some(&q.options)) && !is_approval_only(&BoardWords, Some(&q.question), &q.options))
        .map(|q| q.question);
    let agent_ask = svc.ports.agent_ask_in_thread(&json!(said));
    // Asked while it worked, and delivered before anybody answered: the answer sends it back to its agent.
    let open_ask = around.questions.get(id).and_then(|q| q.open.first()).and_then(|q| q["question"].as_str()).map(String::from);

    let asked = ReviewedCard {
        id: id.into(),
        project_id: card.project.into(),
        delivery_branch: text(r, "delivery_branch"),
        delivery_commit: commit.clone(),
        checks_state: checks_state.clone(),
        checks_commit: text(r, "checks_commit"),
        human_ask: human_ask.clone(),
        claude_task_id: text(r, "claude_task_id"),
    };
    let main_red = !text(r, "claude_task_id").unwrap_or_default().starts_with("main-ci-red:") && svc.ports.main_red(card.project);
    let unseen = delegated || labels.iter().any(|l| l == "invisibile"); // allow-italian: the label's own name
    let checks: Option<Vec<CardCheck>> = serde_json::from_value(bar.clone()).ok();
    let read = LandReadings {
        closes_alone: who_closes(&labels, checks_state.as_deref()) == "conductor",
        own_ci: checks.iter().flatten().any(|c| c.ok && c.skipped != Some(true) && is_ci_evidence_check(c.cmd.as_deref().unwrap_or_default())),
        asks_person: ask_needs_person(&BoardWords, human_ask.as_deref().unwrap_or_default(), class.as_deref()),
        bounce_cap,
        waits_on_owner: waits.is_some(),
        person_spoke: person_spoke_since_review(text(r, "review_at").as_deref(), thread),
        agent_asks: agent_ask.is_some() || open_ask.is_some(),
    };
    let pace = ReviewPace { reconciler: b.reconciler, minutes: b.minutes, unseen, owners: &owners, now };
    let facts = ReviewFacts {
        delegated,
        turn_live,
        approved: text(r, "land_intent").as_deref() == Some("human") || text(r, "stage").as_deref() == Some("ci"),
        checks_queued: checks_state.as_deref() != Some("running") && svc.ports.checks_queued(&asked),
        red_goes_back: checks_state.as_deref() == Some("fail") && !turn_live && red_goes_back(card, b, &bar),
        reviewer_comes: reviewer_comes(r, own, &pace),
        left_to_person: waits.as_deref() == Some("")
            || on_delivery(own["personLookCommit"].as_str())
            || on_delivery(text(r, "ai_review_person_commit").as_deref()),
        conflicting: on_delivery(own["conflictCommit"].as_str()),
        conflict_stuck: on_delivery(own["conflictStuckCommit"].as_str()),
        main_red,
        land_failed: !main_red && svc.ports.land_fell(&asked),
        question: agent_ask.clone().or_else(|| block_ask.clone()).or_else(|| open_ask.clone()).or(waits),
        system_ask: class.as_deref().and_then(|c| parse_ask_class(&Value::from(c))) == Some("system"),
        card: AutoLandCard {
            status: "review".into(),
            archived: Some(false),
            labels: labels.into_iter().map(|label| CardLabel { label }).collect(),
            auto_merge_intent: intent,
            held: Some(own["hold"].is_object()),
            person_review_ok: own["reviewOkCommit"].as_str().map(String::from),
            conflict_asked: Some(owners.conflict == "ai_ask" && own["conflictByAi"] == Value::Bool(true)),
            owners: Some(owners.clone()),
            checks_state,
            checks_commit: text(r, "checks_commit"),
            checks,
            delivery_branch: text(r, "delivery_branch"),
            delivery_commit: commit.clone(),
            human_ask: human_ask.clone(),
            open_questions: None, // read with the thread's question, `agent_asks`
            description,
            human_ask_class: class,
            dispatch_error: text(r, "dispatch_error"),
            review_at: text(r, "review_at"),
            subtask_count: Some(around.open_children.get(id).copied().unwrap_or(0)),
            subtask_done_count: Some(0),
        },
    };
    let decided = decide_review(&facts, &b.board, &read)?;
    Some(match decided.place {
        Place::Moving { code } => Reading {
            place: json!({ "section": "moving", "at": { "key": format!("board.review.at.{code}") }, "lands": decided.lands }),
            wait: None,
        },
        Place::You { code, question, tries } => {
            let vars: Map<String, Value> = [("question", &question), ("tries", &tries)]
                .into_iter()
                .filter_map(|(name, text)| Some((name.to_string(), json!(text.as_deref().filter(|t| !t.is_empty())?))))
                .collect();
            Reading {
                wait: Some(wait_of(code, question.as_deref(), human_ask.as_deref(), block_ask.or(agent_ask).or(open_ask).as_deref())),
                place: json!({ "section": "you", "reason": { "key": format!("board.review.ask.{code}"), "vars": vars }, "lands": decided.lands }),
            }
        }
    })
}
