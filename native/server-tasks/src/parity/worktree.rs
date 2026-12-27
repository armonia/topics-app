use serde_json::Value;

use super::{to_value, Answer};
use crate::api::TaskService;

pub(crate) fn call(svc: &TaskService, name: &str, args: &Value) -> Answer {
    let s = |k: &str| args[k].as_str().unwrap_or_default();
    let o = |k: &str| args[k].as_str();
    let flag = |k: &str| args[k].as_bool().unwrap_or(false);
    // A key left out, `null`, or a value.
    let patch = |k: &str| args.get(k).map(Value::as_str);
    Some(match name {
        "bindTopic" => svc.bind_topic(s("taskId"), s("topicId"), flag("freshSession"), flag("ownChat")).and_then(to_value),
        "startWork" => svc.start_work(s("taskId"), o("reason")).and_then(to_value),
        "bookWork" => svc.book_work(s("taskId"), flag("wentOn")).and_then(to_value),
        "holdWork" => svc.hold_work(s("taskId"), s("reason")).and_then(to_value),
        "stopWork" => svc.stop_work(s("taskId"), args["lastAliveAt"].as_i64()).and_then(to_value),
        "workClockOf" => svc.work_clock_of(s("taskId")).and_then(to_value),
        "raiseAgentUsage" => svc.raise_agent_usage(args).and_then(to_value),
        "nodeRunOf" => svc.node_run_of(s("taskId")).and_then(to_value),
        "nodeRunBriefedAt" => svc.node_run_briefed_at(s("taskId")).and_then(to_value),
        "setNodeRun" => svc.set_node_run(s("taskId"), o("runId"), o("briefedAt")).and_then(to_value),
        "nodeRunIsOpen" => svc.node_run_is_open(s("taskId")).and_then(to_value),
        "closeNodeRun" => svc.close_node_run(s("taskId")).and_then(to_value),
        "retiredNodeRuns" => svc.retired_node_runs().and_then(to_value),
        "setModel" => svc.set_model(s("taskId"), o("model"), patch("effort")).and_then(to_value),
        _ => return None,
    })
}
