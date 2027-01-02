use serde_json::{json, Value};

use super::{to_value, Answer};
use crate::api::{Result, TaskError, TaskService, UpdateArgs};

fn parse<T: serde::de::DeserializeOwned>(value: &Value) -> Result<T> {
    serde_json::from_value(value.clone()).map_err(|e| TaskError::new("driver", e.to_string()))
}

pub(crate) fn call(svc: &TaskService, name: &str, args: &Value) -> Answer {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    let maybe = |key: &str| args[key].as_str();
    let flag = |key: &str| args[key].as_bool().unwrap_or(false);
    // A predicate as the list of the values it accepts; absent accepts all.
    let listed = |key: &'static str, absent: bool| {
        let list = args[key].as_array().cloned();
        move |value: &str| list.as_ref().map_or(absent, |l| l.iter().any(|v| v == value))
    };
    let all = listed("eligible", true);
    Some(match name {
        "update" => parse::<UpdateArgs>(args).and_then(|a| svc.update(&a)).and_then(to_value),
        "claim" => svc.claim(args).and_then(to_value),
        "release" => svc.release(args).and_then(to_value),
        "deferForWait" => svc.wait_seat(text("taskId")).and_then(|seat| svc.defer_for_wait(args, &seat.ask_branch(svc.ports))).and_then(|done| to_value(done.ok())),
        "overflowToMachine" => svc.overflow_to_machine(args).and_then(to_value),
        "bumpDispatchAttempt" => svc.bump_dispatch_attempt(text("taskId"), args["maxAttempts"].as_i64().unwrap_or(0)).and_then(to_value),
        "hasHeavyInFlight" => svc.has_heavy_in_flight().and_then(to_value),
        "liveAgents" => svc.live_agents(maybe("projectId")).and_then(to_value),
        "countOnMachine" => svc.count_on_machine(text("machineId")).and_then(to_value),
        "countRunningOnMachine" => svc.count_running_on_machine(text("machineId"), maybe("exceptTaskId")).and_then(to_value),
        "restingOnMachine" => svc.resting_on_machine(text("machineId")).and_then(to_value),
        "askParkedChildren" => svc.ask_parked_children(text("taskId"), maybe("by"), flag("evenIfLive")).and_then(to_value),
        "sweepParkedChildren" => svc.sweep_parked_children(maybe("by"), &all).and_then(to_value),
        "resolveParkedChildren" => svc.resolve_parked_children(text("taskId"), text("decision"), maybe("by")).and_then(to_value),
        "waitedOutIfCapped" => svc.waited_out_if_capped(text("taskId")).and_then(to_value),
        "sweepMachineWaitedOut" => svc.sweep_machine_waited_out(&all).and_then(to_value),
        "sweepWaitedOut" => svc.sweep_waited_out(&all, &listed("busy", false)).and_then(to_value),
        "sweepUnresolvedProjectParked" => svc.sweep_unresolved_project_parked(&listed("resolvable", true)).and_then(to_value),
        "sweepUnownedBacklog" => svc.sweep_unowned_backlog().and_then(to_value),
        "setDispatchState" => {
            let error = args.get("error").map(Value::as_str);
            svc.set_dispatch_state(text("taskId"), maybe("state"), error).and_then(to_value)
        }
        "setDispatchWeight" => svc.set_dispatch_weight(text("taskId"), maybe("weight")).and_then(to_value),
        "getGlobalAutoDispatch" => svc.get_global_auto_dispatch().and_then(to_value),
        "setGlobalAutoDispatch" => svc.set_global_auto_dispatch(flag("on")).and_then(to_value),
        "getGlobalCap" => svc.get_global_cap(),
        "setGlobalCap" => svc.set_global_cap(args),
        "getSpendCaps" => svc.get_spend_caps(),
        "setSpendCaps" => svc.set_spend_caps(args),
        "projectPaused" => svc.project_paused(maybe("projectId")).and_then(to_value),
        "getChecksMemFloorGB" => svc.get_checks_mem_floor_gb().and_then(to_value),
        "setChecksMemFloorGB" => svc.set_checks_mem_floor_gb(args["gb"].as_f64().unwrap_or(f64::NAN)).and_then(to_value),
        "agentSpend" => svc.agent_spend(),
        "agentSpendClearsAt" => svc.agent_spend_clears_at(args["capCents"].as_f64().unwrap_or(0.0)).map(|at| json!(at)),
        _ => return None,
    })
}
