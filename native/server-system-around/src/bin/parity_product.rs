//! Driver of area `product` for the parity test: one JSON request per line.
//! Every port is answered by the test process, which runs the real TypeScript
//! functions: the driver writes `{"call":..,"args":[..]}` and reads `{"ret":..}`.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_system_around::product::{browser::*, forecast, hub_live::HubLive, panes, plan::*, plan_store, png, ports::*, projects, routes, text, view_html};

fn write_line(v: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

fn read_line() -> Option<Value> {
    let mut line = String::new();
    if std::io::stdin().lock().read_line(&mut line).ok()? == 0 {
        return None;
    }
    serde_json::from_str(&line).ok()
}

fn call(name: &str, args: Value) -> Value {
    write_line(&json!({ "call": name, "args": args }));
    read_line().map(|v| v["ret"].clone()).unwrap_or(Value::Null)
}

fn text_of(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}
fn opt(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}
fn list(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}
fn strings(v: &Value) -> Vec<String> {
    list(v).iter().map(text_of).collect()
}
fn reason(v: &Value) -> text::Reason {
    if v["error"] == true {
        text::Reason::Error { message: opt(&v["message"]), name: opt(&v["name"]) }
    } else {
        text::Reason::Other(opt(&v["text"]))
    }
}

#[derive(Clone, Copy)]
struct Fake;

impl PlanRules for Fake {
    fn is_agent_working(&self, d: Option<&str>) -> bool {
        call("isAgentWorking", json!([d])) == true
    }
    fn awaits_human(&self, card: &Value) -> bool {
        call("awaitsHuman", json!([card])) == true
    }
    fn is_grouping_parent(&self, task: &Value, kids: u32) -> bool {
        call("isGroupingParent", json!([task, kids])) == true
    }
    fn waits_on_person(&self, task: &Value, comments: &[Value], owners: &[String], now: i64) -> bool {
        call("waitOnPerson", json!([task, comments, owners, now])) == true
    }
    fn scheduled_review_minutes(&self, project: &str) -> f64 {
        call("reviewMinutes", json!([project])).as_f64().unwrap_or(0.0)
    }
    fn owner_names(&self) -> Vec<String> {
        strings(&call("ownerNames", json!([])))
    }
    fn duplicate_groups(&self, cards: &[Value]) -> Vec<(String, Vec<String>)> {
        list(&call("duplicateGroups", json!([cards]))).iter().map(|g| (text_of(&g[0]), strings(&g[1]))).collect()
    }
    fn family_labels(&self, ids: &[String], name_of: &dyn Fn(&str) -> String) -> Vec<String> {
        let parents = call("familyIds", json!([ids]));
        let names: serde_json::Map<String, Value> = strings(&parents).iter().map(|id| (id.clone(), name_of(id).into())).collect();
        strings(&call("familyLabels", json!([ids, names])))
    }
    fn unregistered_project_name(&self, id: &str) -> String {
        text_of(&call("unregisteredProjectName", json!([id])))
    }
    fn sort_project_groups(&self, items: &[(String, String, bool)]) -> Vec<usize> {
        list(&call("sortProjectGroups", json!([items]))).iter().filter_map(|i| i.as_u64().map(|i| i as usize)).collect()
    }
    fn plan_source_kinds(&self) -> Vec<String> {
        strings(&call("planSourceKinds", json!([])))
    }
    fn resolve_card(&self, reference: &str, project_id: &str) -> Result<String, String> {
        let found = call("resolveCard", json!([reference, project_id]));
        found["id"].as_str().map(str::to_string).ok_or_else(|| text_of(&found["conflict"]))
    }
    fn parse_status_event(&self, content: &str) -> Option<(String, String)> {
        let found = call("parseStatusEvent", json!([content]));
        found.is_array().then(|| (text_of(&found[0]), text_of(&found[1])))
    }
}

impl ProjectIds for Fake {
    fn project_id_for_path(&self, path: &str) -> String {
        text_of(&call("projectIdForPath", json!([path])))
    }
}

impl PaneKeys for Fake {
    fn project_panes_key(&self, path: &str) -> String {
        text_of(&call("projectPanesKey", json!([path])))
    }
}

impl ProjectFamily for Fake {
    fn family_rows(&self) -> Vec<Value> {
        list(&call("familyRows", json!([])))
    }
    fn slugs_if_family_columns(&self) -> Option<HashMap<String, String>> {
        call("slugs", json!([])).as_object().map(|o| o.iter().map(|(k, v)| (k.clone(), text_of(v))).collect())
    }
    fn projects_inside_worktrees(&self, rows: &[Value]) -> Vec<Value> {
        list(&call("projectsInsideWorktrees", json!([rows])))
    }
    fn canonical_project_for(&self, path: &str, rows: &[Value]) -> Option<Value> {
        Some(call("canonicalProjectFor", json!([path, rows]))).filter(|v| !v.is_null())
    }
    fn refuses_parent(&self, family: &[Value], child: &str, parent: &str) -> bool {
        call("refusesParent", json!([family, child, parent])) == true
    }
    fn set_parent(&mut self, child: &str, parent: &str, _updated_at: &str) {
        call("setParent", json!([child, parent]));
    }
}

fn source(name: &str) -> Result<Vec<Value>, ()> {
    let v = call(name, json!([]));
    v.as_array().cloned().ok_or(())
}

impl ProjectDirSources for Fake {
    fn project_store_paths(&self) -> Result<Vec<Value>, ()> {
        source("projectStorePaths")
    }
    fn topic_project_paths(&self) -> Result<Vec<Value>, ()> {
        source("topicPaths")
    }
    fn worktree_paths(&self) -> Result<Vec<Value>, ()> {
        source("worktreePaths")
    }
    fn terminal_cwds(&self) -> Result<Vec<Value>, ()> {
        source("terminalCwds")
    }
    fn ui_state_values(&self) -> Result<Vec<Value>, ()> {
        source("uiStateValues")
    }
    fn workspace_projects(&self) -> Result<Vec<String>, ()> {
        source("workspaceProjects").map(|v| v.iter().map(text_of).collect())
    }
    fn home_dir(&self) -> String {
        text_of(&call("homeDir", json!([])))
    }
    fn is_broad_cwd(&self, dir: &str, home: &str) -> bool {
        call("isBroadCwd", json!([dir, home])) == true
    }
}

impl ViewsShared for Fake {
    fn escape_html(&self, s: &str) -> String {
        text_of(&call("escapeHtml", json!([s])))
    }
    fn rank_metrics(&self, options: &Value) -> Vec<Value> {
        list(&call("rankMetrics", json!([options])))
    }
    fn metric_labels_in_order(&self, options: &Value) -> Vec<String> {
        strings(&call("metricLabelsInOrder", json!([options])))
    }
    fn rank_columns(&self, spec: &Value) -> Vec<Vec<Value>> {
        list(&call("rankColumns", json!([spec]))).iter().map(list).collect()
    }
    fn group_steps_by_day(&self, steps: &Value) -> Vec<Value> {
        list(&call("groupStepsByDay", json!([steps])))
    }
    fn cell_text(&self, value: &Value, column: &Value, language: &str) -> Option<String> {
        opt(&call("cellText", json!([value, column, language])))
    }
    fn format_price(&self, amount: &Value, currency: &Value, language: &str) -> String {
        text_of(&call("formatPrice", json!([amount, currency, language])))
    }
    fn format_price_note(&self, price: &Value, language: &str) -> String {
        text_of(&call("formatPriceNote", json!([price, language])))
    }
    fn word(&self, language: &str, key: &str) -> Option<String> {
        opt(&call("word", json!([language, key])))
    }
}

impl HubHost for Fake {
    fn base(&self) -> Option<String> {
        opt(&call("base", json!([])))
    }
    async fn get(&self, url: &str, _timeout_ms: u64) -> Result<HubResponse, String> {
        tokio::task::yield_now().await;
        let r = call("get", json!([url]));
        match r["throw"].as_str() {
            Some(e) => Err(e.to_string()),
            None => Ok(HubResponse { status: r["status"].as_u64().unwrap_or(0) as u16, body: text_of(&r["body"]) }),
        }
    }
    fn broadcast(&self, frame: Value) {
        call("broadcast", json!([frame]));
    }
    fn now_ms(&self) -> i64 {
        call("now", json!([])).as_i64().unwrap_or(0)
    }
    fn ingest_waiting(&self, items: Option<&Vec<Value>>) -> Option<Value> {
        Some(call("waiting", json!([items]))).filter(|v| !v.is_null())
    }
}

impl PaneHost for Fake {
    fn broadcast(&self, message: Value) {
        call("broadcast", json!([message]));
    }
    async fn wait_for_attached_pane(&self, context: &str, budget: u64) -> bool {
        call("waitForAttachedPane", json!([context, budget])) == true
    }
    fn pane_attached_to(&self, context: &str) -> bool {
        call("paneAttachedTo", json!([context])) == true
    }
    fn live_url(&self, context: &str) -> Option<String> {
        opt(&call("liveUrl", json!([context])))
    }
    fn announce(&self, url: &str) {
        call("announce", json!([url]));
    }
    async fn dispatch(&self, tool: &str, args: Value, context: &str) -> Result<Value, text::Reason> {
        let r = call("dispatch", json!([tool, args, context]));
        match r.get("throw") {
            Some(t) => Err(reason(t)),
            None => Ok(r["result"].clone()),
        }
    }
    async fn port_ownership_warning(&self, url: &str, project: Option<&str>) -> Option<String> {
        opt(&call("portWarning", json!([url, project])))
    }
    fn media_ref_prefix(&self) -> String {
        "/api/media?path=".into()
    }
    fn is_media_ref(&self, url: &str) -> bool {
        call("isMediaRef", json!([url])) == true
    }
    fn mark_navigated(&self, topic: &str) {
        call("markNavigated", json!([topic]));
    }
    fn is_task_topic(&self, topic: &Value) -> bool {
        call("isTaskTopic", json!([topic])) == true
    }
    fn is_agent_owned(&self, topic: &Value) -> bool {
        call("isAgentOwned", json!([topic])) == true
    }
}

impl LoginHost for Fake {
    fn broadcast(&mut self, message: Value) {
        call("broadcast", json!([message]));
    }
    fn topic_id_by_session_key(&mut self, key: &str) -> Option<String> {
        opt(&call("topicBySessionKey", json!([key])))
    }
    fn record_login_notice(&mut self, context: &str, url: &str, topic: Option<&str>) {
        call("recordNotice", json!([context, url, topic]));
    }
}

#[derive(Default)]
struct State {
    hub: Option<HubLive<Fake>>,
    logins: DetachedLogins,
    attempts: AutoOpenAttempts,
}

fn open_options(v: &Value) -> OpenPaneOptions {
    OpenPaneOptions {
        context_id: text_of(&v["contextId"]),
        url: text_of(&v["url"]),
        title: opt(&v["title"]),
        project_path: opt(&v["projectPath"]),
        force_open: v["forceOpen"].as_bool(),
        navigation_fatal: v["navigationFatal"].as_bool(),
        surface: opt(&v["surface"]),
        keep_page: v["keepPage"].as_bool().unwrap_or(false),
    }
}

async fn run(state: &mut State, op: &str, i: &Value) -> Value {
    let now = i["now"].as_i64().unwrap_or(0);
    let db = || Connection::open(text_of(&i["db"])).and_then(|c| c.execute_batch("PRAGMA foreign_keys = ON").map(|_| c));
    let fail = |e: String| json!({ "err": e });
    let out = match op {
        "parseSections" => Value::Array(
            text::parse_sections(&i["raw"]).into_iter().map(|s| json!({ "name": s.name, "command": s.command, "timeoutSec": topics_server_system_around::product::js::num(s.timeout_sec) })).collect(),
        ),
        "collectSections" => {
            let sections = text::parse_sections(&i["raw"]);
            let mut n = 0;
            json!(text::collect_sections(&sections, |_, _| {
                let r = &i["runs"][n];
                n += 1;
                if r.is_null() { Err(()) } else { Ok((r["code"].as_i64().unwrap_or(1), text_of(&r["stdout"]))) }
            }))
        }
        "bridge" => {
            let r = reason(&i["reason"]);
            json!([text::bridge_error_text(&r), text::bridge_warning_line(now, "tool", "ctx", 500, &r)])
        }
        "httpLog" => json!(text::http_log_line(now, &text_of(&i["method"]), &text_of(&i["path"]), i["status"].as_u64().unwrap_or(0) as u16, i["ms"].as_f64().unwrap_or(0.0))),
        "routeFault" => match text::read_route_fault(|k| opt(&i["env"][k])) {
            Some(f) => json!({ "delayMs": topics_server_system_around::product::js::num(f.delay_ms), "pathPrefix": f.path_prefix }),
            None => Value::Null,
        },
        "settings" => match db() {
            Ok(db) => json!([text::read_muted_projects(&db), text::tab_close_archives(&db)]),
            Err(e) => return fail(e.to_string()),
        },
        "constants" => json!({
            "notArchived": text::not_archived_sql(), "routes": routes::API_ROUTER_ORDER.to_vec(),
            "ws": text::WS_MAX_PAYLOAD_LENGTH, "deflate": text::WS_PER_MESSAGE_DEFLATE,
        }),
        "dispatchRoutes" => {
            let table: Vec<Option<Value>> = list(&i["table"]).into_iter().map(|v| Some(v).filter(|v| !v.is_null())).collect();
            json!(routes::dispatch_route_table(&table, |r| r["answer"].as_str().map(str::to_string)))
        }
        "decodePng" => {
            let bytes: Vec<u8> = list(&i["bytes"]).iter().filter_map(|b| b.as_u64().map(|b| b as u8)).collect();
            match png::decode_png(&bytes) {
                Ok(r) => json!({ "width": r.width, "height": r.height, "data": r.data }),
                Err(e) => return fail(e),
            }
        }
        "encodePng" => {
            let data = list(&i["data"]).iter().filter_map(|b| b.as_u64().map(|b| b as u8)).collect();
            let raster = png::Raster { width: i["width"].as_u64().unwrap_or(0) as u32, height: i["height"].as_u64().unwrap_or(0) as u32, data };
            match png::encode_png(&raster) {
                Ok(b) => json!(b),
                Err(e) => return fail(e),
            }
        }
        "canonical" => {
            let map = i["canon"].clone();
            let (value, pairs) = panes::canonical_pane_snapshot(&i["value"], |p| map[p].as_str().unwrap_or(p).to_string(), now);
            let renames = panes::project_panes_key_renames(&pairs, &Fake);
            json!({
                "value": value,
                "pairs": pairs.iter().map(|p| json!({ "raw": p.raw, "canon": p.canon })).collect::<Vec<_>>(),
                "renames": renames.iter().map(|(from, to)| json!({ "from": from, "to": to })).collect::<Vec<_>>(),
            })
        }
        "paneId" => json!([panes::project_pane_id(&text_of(&i["path"])), panes::project_path_of_pane_id(&text_of(&i["id"]))]),
        "cascade" => panes::compute_cascade(&i["prev"], &i["next"], &strings(&i["already"])),
        "view" => {
            let image = |src: &str| if src.starts_with("drop") { None } else { Some(format!("/img/{src}")) };
            let language = text_of(&i["language"]);
            let fragment = view_html::render_view_fragment(&i["spec"], &language, &image, i["pageUrl"].as_str(), &Fake);
            let document = view_html::document_of(&text_of(&i["spec"]["title"]), &language, &fragment, &Fake);
            json!([fragment, document, view_html::render_view_app_shell(&language, &Fake), view_html::view_resource_uri("x")])
        }
        "planRequest" => {
            let db = match db() {
                Ok(db) => db,
                Err(e) => return fail(e.to_string()),
            };
            let request = plan_store::PlanRequest {
                method: i["method"].as_str().unwrap_or(""),
                pathname: i["pathname"].as_str().unwrap_or(""),
                project_id: i["projectId"].as_str(),
                include_done: i["includeDone"].as_str(),
                view: i["view"].as_str(),
                title: i["title"].as_str(),
                body: &i["body"],
                known_dirs: strings(&i["knownDirs"]),
                author: i["author"].as_str().unwrap_or(""),
            };
            match plan_store::handle(&db, request, &Fake, &Fake) {
                None => Value::Null,
                Some(Ok((status, body))) => json!({ "status": status, "body": body }),
                Some(Err(_)) => json!({ "status": 500 }),
            }
        }
        // One pass of a forecaster that saw nothing yet: what it says and what it stored.
        "forecastPass" => {
            let db = match db() {
                Ok(db) => db,
                Err(e) => return fail(e.to_string()),
            };
            json!(forecast::Forecaster::default().pass(&db, &Fake, now))
        }
        "forecastRead" => {
            let db = match db() {
                Ok(db) => db,
                Err(e) => return fail(e.to_string()),
            };
            let (project, title) = (text_of(&i["projectId"]), text_of(&i["title"]));
            let found = match forecast::read_stored(&db, &project, &title) {
                Ok(None) => forecast::Forecaster::compute_one(&db, &Fake, now, &project, &title).and_then(|found| {
                    found.map(|one| one.store(&db).map(|_| one.forecast)).transpose()
                }),
                stored => stored,
            };
            match found {
                Ok(found) => json!(found),
                Err(e) => return fail(e.to_string()),
            }
        }
        "buildPlan" => {
            let db = match db() {
                Ok(db) => db,
                Err(e) => return fail(e.to_string()),
            };
            let o = PlanOptions {
                project_id: opt(&i["projectId"]),
                include_done: i["includeDone"] == true,
                now_ms: Some(now),
                known_dirs: strings(&i["knownDirs"]),
                owner_names: Some(strings(&i["ownerNames"])),
            };
            match build_plan(&db, &o, &Fake, &Fake) {
                Ok(v) => v,
                Err(e) => return fail(e.to_string()),
            }
        }
        "projectNames" => {
            let registered: Vec<Row> = list(&i["registered"]).iter().filter_map(|r| r.as_object().cloned()).collect();
            let names = projects::build_project_names(&registered, &list(&i["dirs"]), &Fake);
            let entries: Vec<Value> = names.order.iter().filter_map(|k| names.get(k).map(|e| json!([k, e.json()]))).collect();
            json!({ "entries": entries, "picker": projects::list_picker_projects(&registered, &list(&i["dirs"]), &Fake) })
        }
        "displayName" => json!(projects::project_display_name(i["path"].as_str(), i["name"].as_str())),
        "compare" => {
            let mut names = strings(&i["names"]);
            names.sort_by(|a, b| projects::locale_compare(a, b));
            json!(names)
        }
        "backfill" => projects::backfill_project_parents(&mut Fake, i["apply"] != false, now),
        "tokens" => json!(projects::project_path_tokens_in(&i["value"])),
        "knownDirs" => {
            let mut inputs = Vec::new();
            let dirs = projects::known_project_dirs(&Fake, &mut inputs);
            let inside = projects::is_inside_known_project(&PathBuf::from(text_of(&i["probe"])), &dirs);
            json!({ "dirs": dirs, "inputs": inputs, "inside": inside })
        }
        "topicPaths" => match db().and_then(|db| projects::topic_project_paths_of(&db)) {
            Ok(v) => json!(v),
            Err(e) => return fail(e.to_string()),
        },
        "nav" => {
            let (a, b) = (text_of(&i["requested"]), text_of(&i["reached"]));
            json!([settled_url(&a, &b), blank_pane_failure(&a, &b)])
        }
        "openPane" => {
            let answer = open_pane_flow(&Fake, &open_options(&i["options"]), 100, &PathBuf::from(text_of(&i["home"])), now).await;
            json!({ "status": answer.status, "body": answer.body })
        }
        "autoOpen" => {
            let op = AutoOpenOp {
                tool_name: i["toolName"].as_str().unwrap_or(""),
                topic: Some(&i["topic"]).filter(|t| !t.is_null()),
                context_id: i["contextId"].as_str().unwrap_or(""),
                has_override: i["hasOverride"] == true,
            };
            maybe_open_pane_for_page_op(&Fake, &state.attempts, op, 100, &PathBuf::from(text_of(&i["home"])), now).await;
            Value::Null
        }
        "focus" => json!(focus_pane(&Fake, i["contextId"].as_str().unwrap_or(""), 100).await),
        "loginRequest" => {
            let target = LoginTarget { topic_id: opt(&i["topicId"]), session_key: opt(&i["sessionKey"]) };
            match announce_login_request(&mut state.logins, &mut Fake, &text_of(&i["contextId"]), &text_of(&i["url"]), i["detached"] == true, &target, now) {
                Ok(()) => Value::Null,
                Err(()) => return fail("URIError".into()),
            }
        }
        "loginDone" => match route_login_done(&mut state.logins, &mut Fake, &text_of(&i["pathname"]), &text_of(&i["method"]), i["tokenOk"] == true, &i["body"], now) {
            None => Value::Null,
            Some(Ok((status, body))) => json!({ "status": status, "body": body }),
            Some(Err(())) => return fail("URIError".into()),
        },
        "tabContexts" => json!(listed_browser_contexts(i["contexts"].as_array().map(Vec::as_slice))),
        "hubNew" => {
            state.hub = Some(HubLive::new(Fake, strings(&i["topics"])));
            Value::Null
        }
        "hubTick" | "hubRefresh" | "hubSnapshot" => {
            let Some(hub) = &state.hub else { return fail("no hub".into()) };
            match op {
                "hubTick" => hub.tick().await,
                "hubRefresh" => hub.refresh().await,
                _ => return json!({ "out": hub.snapshot().await }),
            }
            Value::Null
        }
        "hubConcurrent" => {
            let Some(hub) = &state.hub else { return fail("no hub".into()) };
            let all = strings(&i["ops"]).into_iter().map(|one| async move {
                match one.as_str() {
                    "refresh" => hub.refresh().await,
                    "snapshot" => drop(hub.snapshot().await),
                    _ => hub.tick().await,
                }
            });
            futures_util::future::join_all(all).await;
            Value::Null
        }
        "renames" => {
            let pairs: Vec<panes::ProjectPathPair> =
                list(&i["pairs"]).iter().map(|p| panes::ProjectPathPair { raw: text_of(&p["raw"]), canon: text_of(&p["canon"]) }).collect();
            json!(panes::project_panes_key_renames(&pairs, &Fake).iter().map(|(from, to)| json!({ "from": from, "to": to })).collect::<Vec<_>>())
        }
        "signals" => match i["task"].as_object() {
            Some(task) => json!(card_signals(task, i["owner"].is_string(), now, i["grouping"] == true)),
            None => return fail("no task".into()),
        },
        "activity" => activity_of(&list(&i["cards"]).iter().collect::<Vec<_>>(), &Fake),
        "countCards" => count_cards(&list(&i["cards"]).iter().collect::<Vec<_>>()),
        "registered" => match db() {
            Ok(db) => json!(projects::load_registered_projects(&db)),
            Err(e) => return fail(e.to_string()),
        },
        "inside" => {
            let allowed: Vec<PathBuf> = strings(&i["allowed"]).into_iter().map(PathBuf::from).collect();
            json!(projects::is_inside_known_project(&PathBuf::from(text_of(&i["probe"])), &allowed))
        }
        "loginReset" => {
            state.logins = DetachedLogins::default();
            Value::Null
        }
        "loginDoneDirect" => {
            let target = LoginTarget { topic_id: opt(&i["topicId"]), session_key: opt(&i["sessionKey"]) };
            match announce_login_done(&mut state.logins, &mut Fake, &text_of(&i["contextId"]), &text_of(&i["reason"]), &target, now) {
                Ok(v) => json!(v),
                Err(()) => return fail("URIError".into()),
            }
        }
        "routeFaultHot" => {
            let fault = i["fault"].as_object().map(|f| text::RouteFault {
                delay_ms: f.get("delayMs").and_then(Value::as_f64).unwrap_or(0.0),
                path_prefix: f.get("pathPrefix").map(text_of).unwrap_or_default(),
            });
            let before = text::current_route_fault().is_some();
            text::set_route_fault(fault);
            let armed = text::current_route_fault();
            let started = std::time::Instant::now();
            text::apply_route_fault(&text_of(&i["path"]), armed.as_ref()).await;
            let waited = started.elapsed().as_millis();
            let out = json!({ "before": before, "prefix": armed.as_ref().map(|f| f.path_prefix.clone()), "waited": waited as u64 });
            out
        }
        _ => return fail(format!("unknown op {op}")),
    };
    json!({ "out": out })
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut state = State::default();
    while let Some(request) = read_line() {
        let reply = run(&mut state, request["op"].as_str().unwrap_or(""), &request["input"]).await;
        write_line(&reply);
    }
}
