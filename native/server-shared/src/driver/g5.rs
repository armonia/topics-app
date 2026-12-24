//! Parity entry points of group g5. What belongs to other cards is faked from
//! what the test hands over (mostly Bun's own answers), in the last argument.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::ports::*;
use crate::server::{project_scripts as scripts, tab_resolver as tabs};
use crate::services::project_path_resolver as resolver;
use crate::services::{profile_stats, project_pause as pause, project_store as store, red_bounce as red, retirement, rework_notes};
use crate::shared::{
    grouping_parent, migration_numbers, plan, plan_decision, plan_file, project_family as family, project_keys, project_label,
    project_name, project_order, spec_duplicate_ids as spec, test_time_slack as slack, workflow,
};

/// `projectIdForPath` of `shared/board-base.ts`.
struct Ids;

impl BoardIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        let name = path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().filter(|n| !n.is_empty()).unwrap_or("project");
        let hash = project_keys::project_hash(path);
        format!("{name}-{}", &hash[..hash.len().min(6)])
    }
}

/// The answers of other cards' functions, as the test recorded them.
struct Fake(Value);

impl BoardText for Fake {
    fn human_author(&self) -> &str {
        self.0["humanAuthor"].as_str().unwrap_or("")
    }
    fn task_statuses(&self) -> Vec<String> {
        get(&self.0["statuses"]).unwrap_or_default()
    }
    fn parse_status_event(&self, content: &str) -> Option<(String, String)> {
        let event = &self.0["events"][content];
        Some((event["from"].as_str()?.into(), event["to"].as_str()?.into()))
    }
    fn is_thread_speech(&self, kind: Option<&str>) -> bool {
        !matches!(kind, Some("status" | "service"))
    }
    fn parse_question_block(&self, text: &str) -> Option<(String, Vec<String>)> {
        let block = &self.0["blocks"][text];
        Some((block["question"].as_str()?.into(), get(&block["options"]).ok()?))
    }
    fn question_asks_human(&self, options: &[String]) -> bool {
        self.0["asksHuman"][json!(options).to_string()].as_bool().unwrap_or(false)
    }
    fn normalize_action_label(&self, text: &str) -> String {
        let letters = regex::Regex::new(r"[^\p{L}\s]").map(|r| r.replace_all(text, " ").into_owned()).unwrap_or_default();
        letters.split(js_text::is_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ").to_lowercase()
    }
    fn land_action_label(&self) -> &str {
        self.0["land"].as_str().unwrap_or("")
    }
    fn plan_revise_label(&self) -> &str {
        self.0["revise"].as_str().unwrap_or("")
    }
}

impl CommentAuthors for Fake {
    fn comment_author_kind(&self, author: Option<&str>) -> String {
        self.0["authorKinds"][author.unwrap_or("")].as_str().unwrap_or("").into()
    }
}

impl AskClasses for Fake {
    fn ask_class_needs_person(&self, raw: Option<&str>) -> Option<bool> {
        self.0["classes"][raw.unwrap_or("")].as_bool()
    }
}

impl TabLinks for Fake {
    fn parse_tab_ref(&self, reference: &str) -> Option<TabTargetRef> {
        get(&self.0["targets"][reference]).ok()
    }
    fn describe_tab_target(&self, _target: &TabTargetRef) -> String {
        self.0["describe"].as_str().unwrap_or("").into()
    }
}

impl TaskIds for Fake {
    fn resolve_task_id_ref(&self, _db: &Connection, reference: &str) -> Result<TaskIdRef, String> {
        let hit = &self.0["taskRefs"][reference];
        match (hit["id"].as_str(), hit.get("conflict")) {
            (Some(id), _) => Ok(TaskIdRef::Id(id.into())),
            (None, Some(conflict)) => Ok(TaskIdRef::Conflict(conflict.clone())),
            _ => Err("no such table".into()),
        }
    }
}

impl ProjectLimits for Fake {
    fn limit_context(&self, _db: &Connection, _now_ms: i64) -> LimitContext {
        let ctx = &self.0["ctx"];
        LimitContext {
            default_value: ctx["value"].as_f64().unwrap_or(10.0),
            default_unit: ctx["unit"].as_str().unwrap_or("pct").into(),
            no_default: get(&ctx["noDefault"]).unwrap_or_default(),
        }
    }
    fn stored_limit(&self, limit: Option<f64>, none: bool) -> Result<Option<f64>, ()> {
        match (none, limit) {
            (true, _) => Ok(None),
            (false, Some(n)) => Ok(Some(n)),
            (false, None) => Err(()),
        }
    }
    fn unit_of_row(&self, unit: Option<&str>) -> String {
        unit.filter(|u| ["pct", "points", "currency"].contains(u)).unwrap_or("points").into()
    }
    fn resolve_project_limit(&self, project_id: &str, stored: Result<Option<f64>, ()>, ctx: Option<&LimitContext>) -> Option<f64> {
        match stored {
            Ok(value) => value,
            Err(()) => ctx.filter(|c| !c.no_default.iter().any(|p| p == project_id)).map(|c| c.default_value),
        }
    }
}

impl TaskTimerReads for Fake {
    fn working_tasks_count_sql(&self) -> &str {
        self.0["countSql"].as_str().unwrap_or("")
    }
    fn oldest_working_board_sql(&self) -> &str {
        self.0["oldestSql"].as_str().unwrap_or("")
    }
}

/// Records what a cascade asked of the registries.
struct Registries {
    config: Value,
    calls: RefCell<Vec<String>>,
}

impl Registries {
    fn listed(&self, key: &str, id: &str) -> bool {
        self.config[key].as_array().is_some_and(|a| a.iter().any(|v| v == id))
    }
    fn call(&self, what: &str, id: &str, fails: &str) -> Result<(), String> {
        self.calls.borrow_mut().push(format!("{what} {id}"));
        if self.listed(fails, id) { Err("boom".into()) } else { Ok(()) }
    }
}

impl retirement::ReconcileDeps for Registries {
    fn archive_topic(&self, id: &str, reason: &str) -> Result<(), String> {
        self.call(&format!("archive:{reason}"), id, "failArchive")
    }
    fn should_retire_topic(&self, id: &str) -> bool {
        !self.listed("protected", id)
    }
    fn tab_close_archives(&self) -> bool {
        self.config["closeArchives"].as_bool().unwrap_or(true)
    }
    fn restore_topic(&self, id: &str) -> Result<(), String> {
        self.call("restore", id, "failRestore")
    }
    fn retire_terminal(&self, id: &str) -> Result<(), String> {
        self.call("terminal", id, "failTerminal")
    }
}

impl AttentionPanes for Registries {
    fn terminal_pane_tombstoned(&self, id: &str) {
        self.calls.borrow_mut().push(format!("tombstoned {id}"));
    }
}

fn get<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    serde_json::from_value(value.clone()).map_err(|e| e.to_string())
}

fn out<T: serde::Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

fn open(value: &Value) -> Result<Connection, String> {
    Connection::open(value.as_str().unwrap_or("")).map_err(|e| e.to_string())
}

fn sql<T>(result: topics_server_core::rusqlite::Result<T>) -> Result<T, String> {
    result.map_err(|e| store::sql_message(&e))
}

fn said<T>(result: Result<T, store::ProjectStoreError>) -> Result<T, String> {
    result.map_err(|e| e.to_string())
}

pub fn call(name: &str, args: &[Value]) -> Option<Result<Value, String>> {
    let (module, function) = name.split_once('.')?;
    let null = Value::Null;
    let a = |i: usize| args.get(i).unwrap_or(&null);
    match module {
        "project_keys" | "project_label" | "project_name" | "project_order" | "grouping_parent" | "migration_numbers" | "spec" | "slack"
        | "plan_file" | "constants" => Some(pure(module, function, &a)),
        "family" => Some(family_call(function, &a)),
        "workflow" => Some(workflow_call(function, &a)),
        "scripts" => Some(scripts_call(function, &a)),
        "red" => Some(red_call(function, &a)),
        "store" => Some(store_call(function, &a)),
        "pause" => Some(pause_call(function, &a)),
        "retirement" => Some(retirement_call(function, &a)),
        "profile" => Some(profile_call(function, &a)),
        "resolver" => Some(resolver_call(function, &a)),
        "tabs" => Some(tabs_call(function, &a)),
        _ => None,
    }
}

type Args<'a> = dyn Fn(usize) -> &'a Value + 'a;

fn unknown(name: &str) -> Result<Value, String> {
    Err(format!("unknown function {name}"))
}

fn pure<'a>(module: &str, function: &str, a: &Args<'a>) -> Result<Value, String> {
    let s = |i: usize| a(i).as_str().unwrap_or("");
    let n = |i: usize| a(i).as_f64().unwrap_or(f64::NAN);
    let strings = |i: usize| get::<Vec<String>>(a(i));
    match (module, function) {
        ("project_keys", "project_hash") => out(project_keys::project_hash(s(0))),
        ("project_keys", "project_panes_key") => out(project_keys::project_panes_key(s(0))),
        ("project_label", "project_label") => out(project_label::project_label(s(0), &get(a(1))?)),
        ("project_name", "from_id") => out(project_name::project_name_from_id(s(0))),
        ("project_name", "unregistered") => out(project_name::unregistered_project_name(s(0))),
        ("project_order", "sort") => {
            let keys: Vec<project_order::ProjectOrderKey> = get(a(0))?;
            out(project_order::sort_project_groups(keys, Clone::clone))
        }
        ("grouping_parent", "is_grouping_parent") => out(grouping_parent::is_grouping_parent(&get(a(0))?, a(1).as_i64().unwrap_or(0))),
        ("migration_numbers", "file_names") => out(migration_numbers::migration_file_names(&strings(0)?)),
        ("migration_numbers", "collisions") => out(migration_numbers::find_number_collisions(&strings(0)?, &strings(1)?)),
        ("spec", "read_headings") => out(spec::read_headings(s(0))),
        ("spec", "next_free_id") => out(spec::next_free_id(&strings(0)?, s(1), s(2))),
        ("spec", "plan") => out(spec::plan_duplicate_ids(s(0), a(1).as_str())),
        ("spec", "apply_renumber") => out(spec::apply_renumber(s(0), &get(a(1))?, s(2))),
        ("spec", "rewrite") => {
            out(spec::rewrite_id_references(s(0), s(1), s(2), &get::<HashSet<i64>>(a(3))?, &get::<HashSet<i64>>(a(4))?))
        }
        ("slack", "parse_forced") => out(slack::parse_forced_slack(a(0).as_str())),
        ("slack", "time_slack") => out(slack::time_slack(n(0), n(1), a(2).as_str())),
        ("slack", "note") => out(slack::time_slack_note(n(0), n(1), n(2))),
        ("plan_file", "is_plan_file") => out(plan_file::is_plan_file(s(0))),
        ("constants", "all") => Ok(json!({
            "planApprove": plan_decision::PLAN_APPROVE_LABEL,
            "planReject": plan_decision::PLAN_REJECT_LABEL,
            "planQuestion": plan_decision::PLAN_APPROVAL_QUESTION,
            "planSourceKinds": plan::PLAN_SOURCE_KINDS,
            "unknownProject": project_name::UNKNOWN_PROJECT_NAME,
            "slackEnv": slack::TIME_SLACK_ENV,
            "maxSlack": slack::MAX_TIME_SLACK,
            "migrationsDir": migration_numbers::MIGRATIONS_DIR,
            "panesPrefix": project_keys::PROJECT_PANES_PREFIX,
            "layoutPrefix": project_keys::PROJECT_LAYOUT_PREFIX,
            "rework": [rework_notes::SERVER_RESTART_NOTE, rework_notes::REALIGN_FAILED_NOTE, rework_notes::MERGED_GATE_RED_NOTE,
                       rework_notes::HEAVY_FOUND_LATE_NOTE, rework_notes::DELIVERY_STOPPED_NOTE],
            "red": [red::RED_BOUNCE_NOTE, red::NODE_PRE_REVIEW_RED_NOTE, red::SCHEDULED_BOUNCE_NOTE, red::REVIEWER_ANSWER_NOTE,
                    red::MAIN_RED_NOTE, red::INHERITED_RED_WAIT],
            "redNumbers": [red::MAX_AUTO_BOUNCES as i64, red::INHERITED_RED_WINDOW_MS],
            "manifests": scripts::MANIFESTS,
            "mergeModes": family::MERGE_MODES,
        })),
        _ => unknown(function),
    }
}

fn family_call<'a>(function: &str, a: &Args<'a>) -> Result<Value, String> {
    let s = |i: usize| a(i).as_str().unwrap_or("");
    match function {
        "merged_board_ids" => out(family::merged_board_ids(&Ids, &get::<Vec<_>>(a(0))?, s(1))),
        "inherited" => out(family::inherited_settings_board_id(&Ids, &get::<Vec<_>>(a(0))?, s(1))),
        "links" => out(family::family_links(&Ids, &get::<Vec<_>>(a(0))?)),
        "parent_map" => out(family::merged_parent_map(&get::<Vec<_>>(a(0))?)),
        "label" => {
            let names: HashMap<String, String> = get(a(2))?;
            out(family::project_family_label(s(0), &get(a(1))?, |id| names.get(id).cloned().unwrap_or_default()))
        }
        "format" => out(family::format_project_family_label(&get(a(0))?)),
        "refuse" => out(family::refuse_parent(&Ids, &get::<Vec<_>>(a(0))?, s(1), a(2).as_str())),
        "is_merge_mode" => out(family::is_merge_mode(a(0))),
        _ => unknown(function),
    }
}

fn workflow_call<'a>(function: &str, a: &Args<'a>) -> Result<Value, String> {
    let s = |i: usize| a(i).as_str().unwrap_or("");
    let fake = |i: usize| Fake(a(i).clone());
    match function {
        "columns" => out(workflow::workflow_columns(&fake(0))),
        "reviewer_models" => out(workflow::parse_reviewer_models(a(0))),
        "ci_phase" => out(workflow::parse_ci_phase(a(0))),
        "minutes" => out(workflow::parse_scheduled_review_minutes(a(0))),
        "covers" => out(workflow::parse_reviewer_covers(a(0))),
        "effective_covers" => out(workflow::effective_reviewer_covers(&get::<Vec<_>>(a(0))?)),
        "rules" => out(workflow::resolve_workflow_rules(a(0), a(1))),
        "person_paths" => out(workflow::parse_person_paths(a(0))),
        "awaits_human" => out(workflow::awaits_human(s(0), a(1).as_str())),
        "awaits_human_sql" => out(workflow::awaits_human_sql(a(0) == &Value::Bool(true), s(1))),
        "agent_ask" => out(workflow::agent_ask_in_thread(&fake(1), &fake(1), &get::<Vec<_>>(a(0))?)),
        "asks_only_approval" => out(workflow::asks_only_approval(&fake(1), s(0))),
        "ask_needs_person" => out(workflow::ask_needs_person(&fake(2), &fake(2), s(0), a(1).as_str())),
        "is_approval_only" => {
            let question = a(0)["question"].as_str();
            out(workflow::is_approval_only(&fake(1), question, &get::<Vec<_>>(&a(0)["options"])?))
        }
        _ => unknown(function),
    }
}

fn scripts_call<'a>(function: &str, a: &Args<'a>) -> Result<Value, String> {
    let s = |i: usize| a(i).as_str().unwrap_or("");
    let yes = |i: usize| a(i).as_bool().unwrap_or(false);
    match function {
        "package" => out(scripts::parse_package_scripts(s(0))),
        "makefile" => out(scripts::parse_makefile_targets(s(0))),
        "toml" => {
            let t = scripts::parse_toml_tables(s(0));
            let tables: Vec<Value> = t.tables.iter().map(|(n, m)| json!([n, m.iter().collect::<Vec<_>>()])).collect();
            let arrays: Vec<Value> =
                t.arrays.iter().map(|(n, l)| json!([n, l.iter().map(|m| m.iter().collect::<Vec<_>>()).collect::<Vec<_>>()])).collect();
            Ok(json!({ "tables": tables, "arrays": arrays }))
        }
        "cargo" => out(scripts::parse_cargo_bins(s(0), yes(1))),
        "pyproject" => out(scripts::parse_pyproject_tasks(s(0))),
        "strip_json" => out(scripts::strip_json_comments(s(0))),
        "deno" => out(scripts::parse_deno_tasks(s(0))),
        "composer" => out(scripts::parse_composer_scripts(s(0))),
        "just" => out(scripts::parse_just_recipes(s(0))),
        "taskfile" => out(scripts::parse_taskfile_tasks(s(0))),
        "detect" => out(scripts::detect_scripts(&scripts::RealFs(Path::new(s(0))))),
        "resolve" => {
            let found = scripts::detect_scripts(&scripts::RealFs(Path::new(s(0))));
            out(scripts::resolve_script(&found, s(1)))
        }
        "install_argv" => out(scripts::install_argv(Path::new(s(0)))),
        "run_argv" => out(scripts::run_script_argv(Path::new(s(0)), &get::<Vec<_>>(a(1))?)),
        "manager" => out(scripts::package_manager_for(Path::new(s(0)))),
        "missing" => out(scripts::missing_package_manager(s(0), |_| yes(1).then(|| "/bin/pm".to_string()))),
        "which" => out(scripts::which(s(0)).is_some()),
        _ => unknown(function),
    }
}

fn red_call<'a>(function: &str, a: &Args<'a>) -> Result<Value, String> {
    let s = |i: usize| a(i).as_str().unwrap_or("");
    let n = |i: usize| a(i).as_u64().unwrap_or(0) as usize;
    let fake = |i: usize| Fake(a(i).clone());
    let strings = |i: usize| get::<Vec<String>>(a(i));
    match function {
        "is_send_back" => out(red::is_system_send_back(s(0))),
        "node_red_message" => out(red::node_pre_review_red_message(n(0), s(1))),
        "node_exhausted" => out(red::node_pre_review_exhausted_reason(s(0), s(1))),
        "node_bounces" => out(red::node_pre_review_bounces(&fake(1), &get::<Vec<_>>(a(0))?)),
        "reopened" => out(red::reopened_by_main_red(&fake(1), &get::<Vec<_>>(a(0))?)),
        "person_word" => out(red::is_person_word(&fake(1), &get(a(0))?)),
        "inherited_check" => out(red::inherited_red_check(a(0).as_str())),
        "main_shows" => out(red::main_shows_check_red(s(0), &strings(1)?)),
        "inherited" => {
            let others: HashMap<String, usize> = get(a(2))?;
            out(red::inherited_red(&strings(0)?, &strings(1)?, |c| others.get(c).copied().unwrap_or(0)))
        }
        "bounces" => out(red::bounces_since_human(&fake(1), &get::<Vec<_>>(a(0))?)),
        "verdict" => out(red::red_bounce_verdict(&fake(3), &get(a(0))?, &get::<Vec<_>>(a(1))?, a(2) == &Value::Bool(true))),
        "scheduled" => out(red::scheduled_bounce_message(n(0), s(1))),
        "exhausted" => out(red::red_exhausted_message(n(0), s(1))),
        "no_outcome" => out(red::no_outcome_message(s(0), n(1))),
        "bounce_message" => out(red::red_bounce_message(n(0), s(1), &strings(2)?)),
        _ => unknown(function),
    }
}

fn store_call<'a>(function: &str, a: &Args<'a>) -> Result<Value, String> {
    let s = |i: usize| a(i).as_str().unwrap_or("");
    if function == "slugify" {
        return out(store::slugify(s(0)));
    }
    let db = open(a(0))?;
    match function {
        "create" => out(said(store::create(&db, &get(a(1))?))?),
        "get" => out(said(store::get(&db, s(1)))?),
        "get_by_slug" => out(said(store::get_by_slug(&db, s(1)))?),
        "get_by_path" => out(said(store::get_by_path(&db, s(1)))?),
        "list" => out(said(store::list(&db, a(1).as_bool()))?),
        "family_rows" => out(said(store::family_rows(&db))?),
        "update" => out(said(store::update(&db, s(1), &get(a(2))?))?),
        "set_family" => out(said(store::set_family(&db, &Ids, s(1), &get(a(2))?))?),
        "archive" => out(said(store::archive(&db, s(1)))?),
        "restore" => out(said(store::restore(&db, s(1)))?),
        "delete" => out(said(store::delete(&db, s(1)))?),
        _ => unknown(function),
    }
}

fn pause_call<'a>(function: &str, a: &Args<'a>) -> Result<Value, String> {
    let s = |i: usize| a(i).as_str().unwrap_or("");
    let now = |i: usize| a(i).as_i64().unwrap_or(0);
    let number = |i: usize| a(i).as_f64();
    let fake = |i: usize| Fake(a(i).clone());
    let row = |i: usize| get::<Option<pause::ProjectQuotaRow>>(a(i));
    match function {
        "midnight" => return out(pause::next_local_midnight(now(0))),
        "state" => return out(pause::pause_state(&fake(4), row(0)?.as_ref(), number(1), now(2), get::<Option<LimitContext>>(a(3))?.as_ref(), None)),
        "paused_now" => return out(pause::is_paused_now(row(0)?.as_ref(), now(1))),
        _ => {}
    }
    let db = open(a(0))?;
    match function {
        "is_paused" => out(pause::project_is_paused(&db, a(1).as_str(), now(2))),
        "read" => out(sql(pause::read_project_quota_row(&db, s(1)))?),
        "set_limit" => out(sql(pause::set_project_limit(&db, s(1), number(2)))?),
        "open" => out(sql(pause::open_pause_if_needed(&db, &fake(4), s(1), number(2), now(3)))?),
        "reconcile" => out(sql(pause::reconcile_pause(&db, &fake(4), s(1), number(2), now(3)))?),
        "continue" => out(sql(pause::continue_project(&db, &fake(4), s(1), number(2), number(3)))?),
        "until_tomorrow" => out(sql(pause::pause_until_tomorrow(&db, s(1), now(2)))?),
        "info" => out(pause::project_pause_info(&db, &fake(4), s(1), number(2), now(3))),
        _ => unknown(function),
    }
}

fn retirement_call<'a>(function: &str, a: &Args<'a>) -> Result<Value, String> {
    let s = |i: usize| a(i).as_str().unwrap_or("");
    let db = open(a(0))?;
    let registries = |i: usize| Registries { config: a(i).clone(), calls: RefCell::default() };
    let with_calls = |value: Result<Value, String>, deps: &Registries| Ok(json!({ "result": value?, "calls": *deps.calls.borrow() }));
    match function {
        "record" => out(retirement::record_retirement(&db, s(1), s(2), a(3).as_str(), a(4).as_str())?),
        "clear" => out(retirement::clear_retirement(&db, s(1), s(2))?),
        "ids" => out(retirement::retired_ids(&db, s(1))?),
        "list_open" => out(retirement::list_open(&db)?),
        "apply" => {
            let deps = registries(2);
            let result = retirement::apply_pane_cascade(&db, &deps, &deps, &get(a(1))?).and_then(out);
            with_calls(result, &deps)
        }
        "reconcile" => {
            let deps = registries(1);
            let result = retirement::reconcile(&db, &deps).and_then(out);
            with_calls(result, &deps)
        }
        _ => unknown(function),
    }
}

fn profile_call<'a>(function: &str, a: &Args<'a>) -> Result<Value, String> {
    let now = |i: usize| a(i).as_i64().unwrap_or(0);
    let number = |i: usize| a(i).as_f64().unwrap_or(0.0);
    match function {
        "streak" => out(profile_stats::streak(&get::<Vec<_>>(a(0))?, now(1))),
        "compute" => out(profile_stats::compute_profile_stats(&open(a(0))?, now(1))),
        "cached" => {
            // Two readings around a change, as the cache serves them.
            let db = open(a(0))?;
            let mut cache = profile_stats::ProfileStatsCache::default();
            let first = cache.profile_stats_cached(&db, now(1));
            sql(db.execute_batch(a(2).as_str().unwrap_or("")))?;
            let second = cache.profile_stats_cached(&db, now(3));
            cache.reset_profile_stats_cache();
            let third = cache.profile_stats_cached(&db, now(3));
            out([first, second, third])
        }
        "presence" => out(profile_stats::compute_presence_counts(&open(a(0))?, &Ids, &Fake(a(4).clone()), number(1), number(2), number(3))),
        _ => unknown(function),
    }
}

fn resolver_call<'a>(function: &str, a: &Args<'a>) -> Result<Value, String> {
    let s = |i: usize| a(i).as_str().unwrap_or("");
    let strings = |i: usize| get::<Vec<String>>(a(i));
    let rows = |i: usize| get::<Vec<resolver::CanonicalProjectRow>>(a(i));
    // `exists` as a list of paths, or the disk.
    let listed = |i: usize| get::<Option<HashSet<String>>>(a(i));
    match function {
        "aliases" => out(resolver::AliasPathFinder::new(s(1)).alias_paths_of(s(0))),
        "resolve" => {
            let mut finder = resolver::AliasPathFinder::new(s(2));
            out(resolver::resolve_project_path(&Ids, s(0), &get::<Vec<_>>(a(1))?, |p| finder.alias_paths_of(p)))
        }
        "facts" => out(resolver::read_git_checkout_facts(s(0))),
        "vanished" => out(resolver::vanished_worktree_parent(s(0), &rows(1)?, a(2).as_str())),
        "canonical" | "inside_worktrees" => {
            let owners: HashMap<String, String> = get::<Option<_>>(a(3))?.unwrap_or_default();
            let owner = |p: &str| owners.get(p).cloned();
            let deps = resolver::CanonicalProjectDeps { git_facts: None, worktree_owner: Some(&owner), worktree_root: a(2).as_str() };
            if function == "canonical" {
                out(resolver::canonical_project_for(s(0), &rows(1)?, &deps))
            } else {
                out(resolver::projects_inside_worktrees(&rows(1)?, &deps))
            }
        }
        "selectable" => {
            let set = listed(3)?;
            let probe = |p: &str| set.as_ref().is_some_and(|s| s.contains(p));
            let exists: Option<&dyn Fn(&str) -> bool> = set.as_ref().map(|_| &probe as &dyn Fn(&str) -> bool);
            out(resolver::is_selectable_project_dir(s(0), s(1), s(2), exists))
        }
        "scan" => out(resolver::scan_workspace_projects(s(0))),
        "candidates" => out(resolver::build_project_candidates(&get::<Vec<_>>(a(0))?, s(1), &strings(2)?)),
        "parent_dir" => {
            let set = listed(3)?;
            let probe = |p: &str| set.as_ref().is_some_and(|s| s.contains(p));
            let exists: Option<&dyn Fn(&str) -> bool> = set.as_ref().map(|_| &probe as &dyn Fn(&str) -> bool);
            out(resolver::new_project_parent_dir(&strings(0)?, s(1), s(2), exists))
        }
        "scaffold" => {
            let db = a(0).as_str().map(|_| open(a(0))).transpose()?;
            out(resolver::scaffold_new_project(&Ids, db.as_ref(), s(1), s(2), s(3), &strings(4)?)?)
        }
        _ => unknown(function),
    }
}

fn tabs_call<'a>(function: &str, a: &Args<'a>) -> Result<Value, String> {
    let s = |i: usize| a(i).as_str().unwrap_or("");
    match function {
        "addressable" => out(tabs::is_addressable_project_path(s(0))),
        "dir_on_disk" => out(tabs::project_dir_on_disk(s(0))),
        "known_paths" => out(tabs::known_project_paths(&open(a(0))?)),
        "resolve" => {
            let db = open(a(0))?;
            let fake = Fake(a(2).clone());
            let extra = &a(2)["deps"];
            let contexts: Option<Vec<tabs::BrowserContext>> = get(&extra["contexts"])?;
            let delegated: Option<Vec<String>> = get(&extra["delegated"])?;
            let cwds: Option<HashMap<String, String>> = get(&extra["cwds"])?;
            let list_contexts = || contexts.clone().unwrap_or_default();
            let list_delegated = || delegated.clone().unwrap_or_default();
            let cwd = |id: &str| cwds.as_ref().and_then(|c| c.get(id).cloned());
            let deps = tabs::TabResolverDeps {
                db: &db,
                board_ids: &Ids,
                links: &fake,
                task_ids: &fake,
                list_browser_contexts: Some(&list_contexts),
                list_delegated_context_ids: Some(&list_delegated),
                resolve_cwd_for_topic: Some(&cwd),
            };
            out(tabs::resolve_tab_ref(s(1), &deps))
        }
        _ => unknown(function),
    }
}
