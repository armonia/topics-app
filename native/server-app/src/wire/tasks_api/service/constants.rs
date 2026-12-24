//! The constants of `shared/*` and `services/*` the routes repeat, by their TS
//! names. Taken from the crate that owns each one; the literals are those no
//! crate exposes, copied from the TypeScript named beside them.

use serde_json::{json, Value};
use topics_server_review::checks::parse::static_rails_check;
use topics_server_tasks::pure::{board_contract, board_parking, comment_author, task_comment_service};
use topics_server_tasks::pure::board_base::TASK_STATUSES;
use topics_server_tasks::side::cards::workflow::{STAGE_CI, WORKFLOW_COLUMNS};
use topics_server_tasks::side::runs::ask_routing::DEAD_QUESTION_LINE;

/// `ASK_CLASSES` of `shared/ask-class.ts`.
pub(super) const ASK_CLASSES: [&str; 8] = ["visual", "money", "public", "people", "irreversible", "decision", "technical", "system"];

/// `WORKFLOW_COLUMNS` with the labels of `STATUS_COLUMN_LABEL` (`shared/workflow.ts`).
fn columns() -> Vec<Value> {
    WORKFLOW_COLUMNS
        .iter()
        .map(|&(id, base)| {
            let label = match id {
                "backlog" => "Backlog",
                "todo" => "Todo",
                "in_progress" => "In Progress",
                "review" => "Review",
                "done" => "Done",
                _ => "CI",
            };
            let mut column = json!({ "id": id, "label": label, "base": base });
            if id == STAGE_CI {
                column["explicitOnly"] = json!(true);
            }
            column
        })
        .collect()
}

pub(super) fn all() -> Value {
    let rails = static_rails_check();
    json!({
        "TASK_STATUSES": TASK_STATUSES,
        "ASK_CLASSES": ASK_CLASSES,
        "WORKFLOW_COLUMNS": columns(),
        // `shared/workflow.ts`.
        "CI_PHASE_MODES": ["before", "after", "off"],
        "MAX_PERSON_PATHS": 200,
        "STAGE_CI": STAGE_CI,
        // `services/tasks/shared-constants.ts`.
        "AUTO_PROJECT_ID": "_auto",
        "UNASSIGNED_PROJECT_ID": "_none",
        "AGENT_AUTHOR": comment_author::AGENT_AUTHOR,
        "AGENT_AUTHOR_PREFIX": comment_author::AGENT_AUTHOR_PREFIX,
        // `lib/request-signer.ts`, `lib/abort-cause.ts`.
        "PERSON_SIGNER": "user",
        "STOP_CAUSE_HEADER": "x-topics-stop-cause",
        "NODE_RUN_CREATE_REFUSAL": {
            "error": topics_server_fleet::nodes::run_rules::NODE_RUN_CREATE_ERROR,
            "code": topics_server_fleet::nodes::run_rules::NODE_RUN_CREATE_CODE,
        },
        "MIRROR_KEY_PREFIX": topics_server_dispatcher::api::MIRROR_KEY_PREFIX,
        // `lib/wait-after-failed-land.ts`.
        "MERGE_WAIT_REFUSED": "The last land of this card FAILED and nothing has put it back in the merge queue: waiting for the merge would park a card nobody lands. Fix the branch, then deliver it again with update_task(status=\"review\") and a summary: that relaunches the land. Do not call wait_for_condition for this.",
        "DEAD_QUESTION_LINE": DEAD_QUESTION_LINE,
        "FRESH_SESSION_NOTE": task_comment_service::FRESH_SESSION_NOTE,
        // `services/turn-gate.ts`.
        "PERSON": { "kind": "person" },
        "MAX_CHECKS": board_contract::MAX_CHECKS,
        "STATIC_RAILS_CHECK": { "name": rails.name, "cmd": rails.cmd },
        // `lib/bounded-spawn.ts`.
        "SPAWN_TIMEOUT": { "query": 30_000, "write": 120_000, "commit": 300_000, "long": 600_000 },
        // `PARKED_*` of `shared/board-base.ts`.
        "PARKED_STOPPED": "stopped",
        "PARKED_WAITED_OUT": "waited_out",
        "NOTE_ARCHIVED_BY_HUMAN": board_parking::NOTE_ARCHIVED_BY_HUMAN,
        "NOTE_STOPPED_BY_HUMAN": board_parking::NOTE_STOPPED_BY_HUMAN,
        "NOTE_UNQUEUED_BY_HUMAN": board_parking::NOTE_UNQUEUED_BY_HUMAN,
    })
}
