//! The envelopes of a resume and the busy-database test: the pure part of
//! `task-dispatcher-resume.ts`.

use serde_json::{json, Value};
use topics_server_dispatcher::ports::PortError;
use topics_server_dispatcher::resume::{continue_nudge, is_sqlite_busy, resume_prompt};
use topics_server_dispatcher::resume_rules as rules;

use crate::Answer;

pub async fn call(name: &str, args: &Value) -> Answer {
    let text = |key: &str| args.get(key).and_then(Value::as_str).unwrap_or_default();
    let flag = |key: &str| args.get(key).and_then(Value::as_bool).unwrap_or(false);
    let out = match name {
        "rules" => json!({
            "LAND_ACTION_LABEL": rules::LAND_ACTION_LABEL,
            "ACCEPTANCE_BAR_RULE": rules::ACCEPTANCE_BAR_RULE,
            "PREVIEW_RULE": rules::PREVIEW_RULE,
            "REAL_DATA_RULE": rules::REAL_DATA_RULE,
            "RECOMMENDED_OPTION_RULE": rules::RECOMMENDED_OPTION_RULE,
            "REVIEW_CARD_RULE": rules::REVIEW_CARD_RULE,
        }),
        "buildResume" => resume_prompt(text("id"), text("message"), flag("hasBar"), text("clock")).into(),
        "continueNudge" => continue_nudge(text("id"), flag("lastChance")).into(),
        "isSqliteBusy" => {
            let code = args.get("code").and_then(Value::as_str).map(str::to_string);
            is_sqlite_busy(&PortError { message: text("message").to_string(), code, name: None }).into()
        }
        _ => return None,
    };
    Some(Ok(out))
}
