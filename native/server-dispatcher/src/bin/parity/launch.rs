//! The pure functions of the launch part: the chip text of a start error and
//! the two kickoffs, rendered from the facts the test passes.

use serde_json::{json, Value};
use topics_server_dispatcher::{kickoff, launch};

use crate::Answer;

fn facts(v: &Value) -> kickoff::KickoffFacts {
    let text = |key: &str| v.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
    let list = |key: &str| v.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let strings = |key: &str| list(key).iter().filter_map(Value::as_str).map(str::to_string).collect();
    let flag = |key: &str| v.get(key).and_then(Value::as_bool).unwrap_or(false);
    kickoff::KickoffFacts {
        board: v.get("board").cloned().unwrap_or(Value::Null),
        children: list("children"),
        comments: list("comments"),
        feedback_tags: strings("feedbackTags"),
        bar_line: v.get("barLine").and_then(Value::as_str).map(str::to_string),
        check_cmds: strings("checkCmds"),
        ci_e2e: flag("ciE2e"),
        ci_unit: flag("ciUnit"),
        kickoff_rules: text("kickoffRules"),
        formatted_rules: strings("formattedRules"),
        long_commands: text("longCommands"),
        clock_line: text("clockLine"),
        language_directive: text("languageDirective"),
        lessons: strings("lessons"),
        evidence_dir: text("evidenceDir"),
        work_branch: text("workBranch"),
    }
}

pub async fn call(name: &str, args: &Value) -> Answer {
    let task = &args["task"];
    let number = |key: &str| args.get(key).and_then(Value::as_u64).unwrap_or(0) as u32;
    let answer = match name {
        "start_error_text" => json!(launch::start_error_text(args["message"].as_str().unwrap_or_default())),
        "kickoff" => json!(kickoff::render_kickoff(task, &facts(&args["facts"]))),
        "fanout_kickoff" => json!(kickoff::render_fanout_kickoff(task, &facts(&args["facts"]), number("idx"), number("total"))),
        _ => return None,
    };
    Some(Ok(answer))
}
