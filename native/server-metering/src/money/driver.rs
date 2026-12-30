//! Operations of this area reachable from the parity test, with fakes for the
//! ports that answer from what the test hands over.

use std::cell::RefCell;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection};

use super::api::{CacheCost, CallUsage, TokenParts, TurnUsage};
use super::cloud::{self, CloudPaceBrake};
use super::context::{self, DeclaredWindows};
use super::history::{self, QuotaSample, ReadingsCache};
use super::hub_budget::{self, HubBudget};
use super::js::{self, num, opt_num};
use super::ports::*;
use super::project_limit::{LimitUnit, ProjectLimits};
use super::project_quota::{self, QuotaSources};
use super::quota_use::{self, QuotaUseInput};
use super::quota_use_days::DayStore;
use super::transcripts::{DispatchUsageReader, TranscriptCalls, TranscriptUsageReader};
use super::{budget, ledger, people, pricing, project_calls, store, turn_capture};

#[derive(Default)]
struct Fake {
    args: Value,
}

impl Workspace for Fake {
    fn project_id_for_path(&self, path: &str) -> String {
        self.args["ids"][path].as_str().map_or_else(|| format!("unknown:{path}"), str::to_string)
    }
    fn board_project_for_session(&self, _db: &Connection, session_key: &str) -> rusqlite::Result<Option<String>> {
        Ok(self.args["cards"][session_key].as_str().map(str::to_string))
    }
    fn channel_only_people(&self, _db: &Connection) -> rusqlite::Result<HashSet<String>> {
        Ok(self.args["channelOnly"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect())
    }
    fn is_channel_icon(&self, icon: &str) -> bool {
        matches!(icon, "Discord" | "WhatsApp" | "Telegram")
    }
    fn find_claude_transcript(&self, cwd: &str, sid: &str) -> Option<PathBuf> {
        let path = self.claude_transcript_path(cwd, sid);
        path.exists().then_some(path)
    }
    fn claude_transcript_path(&self, _cwd: &str, sid: &str) -> PathBuf {
        PathBuf::from(self.args["transcriptDir"].as_str().unwrap_or("/nowhere")).join(format!("{sid}.jsonl"))
    }
    fn newest_claude_opus(&self) -> String {
        self.args["newestOpus"].as_str().unwrap_or("claude-opus-5-6").to_string()
    }
    fn worktrees_root(&self) -> PathBuf {
        PathBuf::from(self.args["worktreesRoot"].as_str().unwrap_or("/nowhere/worktrees"))
    }
}

impl DeviceClock for Fake {
    fn device_time_zone(&self) -> String {
        self.args["zone"].as_str().unwrap_or("UTC").to_string()
    }
}

impl PlanLogin for Fake {
    fn login_email(&self) -> Result<Option<String>, String> {
        Ok(self.args["email"].as_str().map(str::to_string))
    }
    fn read_usage(&self) -> Result<Option<PlanUsage>, String> {
        let window = |v: &Value| {
            v.is_object().then(|| PlanWindow { utilization: v["utilization"].as_f64().unwrap_or(0.0), resets_at_ms: v["resetsAtMs"].as_f64() })
        };
        let u = &self.args["usage"];
        Ok(u.is_object().then(|| PlanUsage { five_hour: window(&u["fiveHour"]), seven_day: window(&u["sevenDay"]) }))
    }
}

/// The window table as answers recorded by the test from Bun's own functions.
struct FakeTable<'a>(&'a Value);

impl FakeTable<'_> {
    fn window(v: &Value) -> ContextWindow {
        ContextWindow { tokens: v["tokens"].as_f64().unwrap_or(0.0), known: v["known"] == true }
    }
    fn level(value: f64, limits: &Value) -> ContextLevel {
        match () {
            () if value >= limits[1].as_f64().unwrap_or(f64::MAX) => ContextLevel::Critical,
            () if value >= limits[0].as_f64().unwrap_or(f64::MAX) => ContextLevel::Warn,
            () => ContextLevel::Ok,
        }
    }
}

impl ContextTable for FakeTable<'_> {
    fn context_window_for(&self, model: Option<&str>, declared: Option<f64>) -> ContextWindow {
        let key = json!([model, declared.map(num)]).to_string();
        Self::window(&self.0["windows"][key])
    }
    fn window_covering_measure(&self, window: ContextWindow, model: Option<&str>, used: f64) -> ContextWindow {
        let key = json!([num(window.tokens), window.known, model, num(used)]).to_string();
        self.0["covering"].get(&key).map_or(window, Self::window)
    }
    fn window_model_for(&self, per_call: Option<&str>, requested: Option<&str>) -> Option<String> {
        let key = json!([per_call, requested]).to_string();
        self.0["windowModel"][key].as_str().map(str::to_string)
    }
    fn default_context_window(&self) -> f64 {
        self.0["defaultWindow"].as_f64().unwrap_or(0.0)
    }
    fn level_from_percent(&self, percent: f64) -> ContextLevel {
        Self::level(percent, &self.0["percentLevels"])
    }
    fn level_from_tokens(&self, used: f64) -> ContextLevel {
        Self::level(used, &self.0["tokenLevels"])
    }
}

struct FakeHub {
    answers: Value,
    posts: Arc<Mutex<Vec<Value>>>,
}

impl HubSource for FakeHub {
    fn base(&self) -> Option<String> {
        Some("http://hub".into())
    }
    fn get_json(&self, url: &str) -> Result<Value, String> {
        let path = url.rsplit('/').next().unwrap_or("");
        self.answers.get(path).cloned().ok_or_else(|| format!("{path} -> 404"))
    }
    fn post_json(&self, url: &str, body: &str) -> Result<bool, String> {
        self.posts.lock().unwrap_or_else(|e| e.into_inner()).push(json!([url, body]));
        Ok(true)
    }
}

thread_local! {
    static TRANSCRIPTS: RefCell<TranscriptCalls> = RefCell::default();
    static USAGE: RefCell<TranscriptUsageReader> = RefCell::default();
    static DISPATCH: RefCell<DispatchUsageReader> = RefCell::default();
    static SAMPLER: RefCell<history::QuotaSampler> = RefCell::default();
}

static DECLARED: LazyLock<Mutex<DeclaredWindows>> = LazyLock::new(Default::default);

fn text(v: &Value) -> Option<&str> {
    v.as_str()
}

fn f(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}

fn samples(v: &Value) -> Vec<QuotaSample> {
    v.as_array().into_iter().flatten().filter_map(QuotaSample::from_value).collect()
}

fn open(args: &Value) -> Result<Connection, String> {
    Connection::open(args["db"].as_str().unwrap_or("")).map_err(|e| e.to_string())
}

fn live_calls(v: &Value) -> Vec<(CallUsage, Option<String>)> {
    v.as_array().into_iter().flatten().map(|c| (CallUsage::from_value(c), c["model"].as_str().map(str::to_string))).collect()
}

fn turn(v: &Value) -> TurnUsage {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

fn parts(v: &Value) -> Option<TokenParts> {
    v.is_object().then(|| TokenParts { billable: f(&v["billable"]), cache_read: f(&v["cacheRead"]) })
}

fn price(p: Option<super::model_pricing::ModelPrice>) -> Value {
    p.map_or(Value::Null, |p| {
        let mut out = json!({ "input": num(p.input), "output": num(p.output), "cacheRead": num(p.cache_read) });
        if let Some(long) = p.long_prompt {
            out["longPrompt"] = json!({ "over": num(long.over), "input": num(long.input), "output": num(long.output) });
        }
        if let Some(r) = p.fast {
            out["fast"] = json!({ "input": num(r.input), "output": num(r.output) });
        }
        out
    })
}

fn choice_inputs(args: &Value) -> Vec<cloud::CloudSeat> {
    let rows: Vec<CloudAccountRow> = args["rows"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|r| CloudAccountRow {
            account: text(&r["account"]).unwrap_or_default().into(),
            label: text(&r["label"]).map(str::to_string),
            tier: text(&r["tier"]).map(str::to_string),
            state: text(&r["state"]).unwrap_or_default().into(),
            five_hour: r["fiveHour"].as_f64(),
            seven_day: r["sevenDay"].as_f64(),
            until: r["until"].as_f64(),
            week_resets_at_ms: r["weekResetsAtMs"].as_f64(),
        })
        .collect();
    let mut seats = cloud::cloud_seats(
        &rows,
        |name| (f(&args["load"][name]["live"]), f(&args["load"][name]["young"])),
        |name| args["refused"][name].as_f64(),
    );
    for seat in &mut seats {
        seat.ended = serde_json::from_value(args["load"][&seat.name]["ended"].clone()).unwrap_or_default();
    }
    seats
}

fn run(op: &str, a: &Value) -> Result<Value, String> {
    let fake = Arc::new(Fake { args: a.clone() });
    let db_error = |e: rusqlite::Error| e.to_string();
    let now = f(&a["now"]);
    let model = text(&a["model"]).unwrap_or("");
    Ok(match op {
        "money.price" => json!({
            "price": price(pricing::model_price(model)),
            "own": price(pricing::own_model_price(model)),
        }),
        "money.cost" => num(pricing::calculate_cost(model, f(&a["input"]), f(&a["output"]), a["fast"] == true)),
        "money.cacheCost" => num(pricing::calculate_cost_with_cache(&CacheCost {
            model,
            fresh_input_tokens: f(&a["freshInputTokens"]),
            output_tokens: f(&a["outputTokens"]),
            fast_mode: a["fastMode"] == true,
            cache_read_tokens: f(&a["cacheReadTokens"]),
            cache_creation_tokens: f(&a["cacheCreationTokens"]),
            cache_creation1h_tokens: f(&a["cacheCreation1hTokens"]),
        })),
        "money.callsCost" => num(pricing::calls_cost_usd(&live_calls(&a["calls"]), model)),
        "money.apiCallCost" => opt_num(pricing::api_call_cost_usd(text(&a["model"]), &a["call"])),
        "money.unknownModels" => pricing::unknown_priced_models().into(),
        "money.turn" => {
            let total = a["calls"].as_array().into_iter().flatten().fold(TurnUsage::default(), |t, c| {
                pricing::accumulate_turn_usage(t, &CallUsage::from_value(c))
            });
            json!({ "total": total, "parts": pricing::turn_usage_parts(&total), "wire": pricing::turn_usage_wire(&total) })
        }
        "money.turnParts" => json!(pricing::turn_usage_parts(&turn(&a["usage"]))),
        "money.tokens" => {
            let p = parts(&a["parts"]);
            json!([
                num(pricing::cost_tokens(p.as_ref())),
                num(pricing::context_tokens(p.as_ref())),
                pricing::parts_from_message(f(&a["usagePromptTokens"]), f(&a["usageCompletionTokens"]), f(&a["cacheReadTokens"])),
                pricing::parts_from_task(f(&a["agentTokens"]), f(&a["agentCacheReadTokens"])),
            ])
        }
        "money.declare" => {
            let mut declared = DECLARED.lock().unwrap_or_else(|e| e.into_inner());
            declared.publish(text(&a["provider"]).unwrap_or(""), a["windows"].as_object());
            opt_num(declared.declared_for(text(&a["model"])))
        }
        "money.context" => {
            let table = FakeTable(&a["table"]);
            let declared = DeclaredWindows::default();
            let m = &a["measure"];
            let window = context::window_for_measure(
                &table,
                &declared,
                text(&m["model"]),
                f(&m["windowTokens"]),
                m["estimated"] == true,
                f(&m["usedTokens"]),
                text(&a["current"]),
            );
            let usage = context::classify_context(&table, f(&m["usedTokens"]), window);
            json!({
                "window": { "tokens": num(window.tokens), "known": window.known },
                "usage": usage.to_value(),
                "wire": context::context_update_from_usage(&usage, text(&a["current"]), &a["cost"]),
                "built": context::build_context_update(
                    &table, &declared, f(&m["usedTokens"]), text(&a["current"]), text(&m["model"]), a["declared"].as_f64(), &a["cost"],
                ),
                "tokens": num(context::context_tokens_from_usage(&a["usageRow"])),
            })
        }
        "money.sideCall" => {
            let call = ledger::side_call_of(a);
            if a["db"].is_string() {
                ledger::record_side_call(&open(a)?, &call).map_err(db_error)?;
            }
            json!({ "call": call.to_value(), "log": ledger::format_side_call_log(&call) })
        }
        "money.store" => {
            let store = store::UsageStore::new(Path::new(text(&a["dir"]).unwrap_or(""))).map_err(|e| e.to_string())?;
            for record in a["append"].as_array().into_iter().flatten() {
                store.append(record)?;
            }
            if a["rebuild"] == true {
                store.rebuild_summary()?
            } else {
                Value::Null
            }
        }
        "money.orphan" => store::is_orphan_tmp(text(&a["name"]).unwrap_or(""), f(&a["pid"]) as u32, now).into(),
        "money.history" => {
            let lines = samples(&a["samples"]);
            let hours = history::points_per_hour(&lines, f(&a["since"]), now);
            json!({
                "points": hours.entries().iter().map(|(h, p)| json!([num(*h), num(*p)])).collect::<Vec<_>>(),
                "readings": history::latest_readings(&lines).iter().map(|r| r.to_value()).collect::<Vec<_>>(),
                "weeks": history::accounts_from_history(&lines, now).iter()
                    .map(|w| json!({ "usedPct": num(w.used_pct), "resetsAtMs": opt_num(w.resets_at_ms) }))
                    .collect::<Vec<_>>(),
            })
        }
        "money.fiveHour" => {
            let cache = ReadingsCache::default();
            let file = Path::new(text(&a["file"]).unwrap_or(""));
            let five = cache.current_five_hour(now, file, text(&a["account"]), a["rotating"] == true);
            let reading = cache.claude_reading_of(text(&a["label"]), text(&a["name"]).unwrap_or(""), now, file);
            json!({
                "five": five.map(|r| json!({
                    "utilization": num(r.utilization), "resetsAtMs": num(r.resets_at_ms),
                    "observedAtMs": num(r.observed_at_ms), "account": r.account,
                })),
                "claude": reading.map(|(pct, at)| json!({ "fiveHour": null, "sevenDay": num(pct), "resetsAtMs": opt_num(at) })),
            })
        }
        "money.sample" => {
            let file = Path::new(text(&a["file"]).unwrap_or(""));
            SAMPLER.with_borrow_mut(|s| s.round(file, now, &*fake)).into()
        }
        "money.cloud" => {
            let lines = samples(&a["samples"]);
            let pace = cloud::cloud_pace(&lines, now);
            let seats = choice_inputs(a);
            let priority = a["priority"].as_f64();
            let client = a["client"] == true;
            json!({
                "pace": pace.to_value(),
                "seats": seats.iter().map(|s| s.to_value()).collect::<Vec<_>>(),
                "choice": cloud::choose_cloud_seats(Some(&pace), &seats, now, &Default::default()).to_value(),
                "launch": cloud::cloud_launch_accounts(Some(&pace), &seats, priority, client, now, &Default::default()),
                "hold": cloud::cloud_hold_reason(Some(&pace), &seats, now, &*fake, &Default::default()),
                "wait": cloud::pace_wait_reason(&pace),
            })
        }
        "money.brake" => {
            let seats = choice_inputs(a);
            let mut brake = CloudPaceBrake::new(PathBuf::from(text(&a["file"]).unwrap_or("")));
            brake.set_seats(move |_| seats.clone());
            brake.hold_reason(a["priority"].as_f64(), now, a["client"] == true, None, &*fake).into()
        }
        "money.cloudQuota" => cloud::parse_cloud_quota(text(&a["stdout"]).unwrap_or("")).as_str().into(),
        "money.weeklyLimit" => cloud::parse_cloud_weekly_limit(text(&a["message"]).unwrap_or(""), now)
            .map_or(Value::Null, |(until, reason)| json!({ "untilMs": num(until), "reason": reason })),
        "money.transcript" => {
            let path = Path::new(text(&a["path"]).unwrap_or(""));
            let calls = TRANSCRIPTS.with_borrow_mut(|t| t.read(path));
            let usage = USAGE.with_borrow_mut(|t| t.read(path));
            json!({ "calls": calls.iter().map(|c| c.to_value()).collect::<Vec<_>>(), "usage": usage.to_value() })
        }
        "money.dispatch" => {
            let db = open(a)?;
            let key = text(&a["sessionKey"]).unwrap_or("");
            DISPATCH.with_borrow_mut(|d| USAGE.with_borrow_mut(|u| d.read(&db, &*fake, u, key))).to_value()
        }
        "money.people" => {
            let db = open(a)?;
            let file = PathBuf::from(text(&a["history"]).unwrap_or(""));
            let computed = TRANSCRIPTS.with_borrow_mut(|calls| {
                let mut read = people::transcript_reader(&*fake, calls);
                people::compute_calls(&db, f(&a["days"]), now, &file, &mut read)
            });
            let computed = computed.map_err(db_error)?;
            json!({
                "computed": computed.to_value(),
                "people": people::people_usage(&computed, &db, &*fake).map_err(db_error)?,
                "details": a["persons"].as_array().into_iter().flatten()
                    .map(|p| people::person_detail(&computed, &db, p.as_str()).map_err(db_error))
                    .collect::<Result<Vec<_>, _>>()?,
            })
        }
        "money.requestText" => people::request_text_of(text(&a["content"]).unwrap_or("")).into(),
        "money.listTranscripts" => {
            let root = Path::new(text(&a["root"]).unwrap_or(""));
            let mut files = project_calls::list_transcripts(root, &mut project_calls::OldStats::default());
            files.sort_by(|x, y| x.path.as_os_str().cmp(y.path.as_os_str()));
            files.iter().map(|t| json!({ "path": t.path.to_string_lossy(), "sessionId": t.session_id, "nested": t.nested })).collect::<Vec<_>>().into()
        }
        "money.projectQuota" => {
            let db = open(a)?;
            let files: Vec<project_calls::TranscriptFile> = a["files"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|t| project_calls::TranscriptFile {
                    path: PathBuf::from(text(&t["path"]).unwrap_or("")),
                    mtime_ms: f(&t["mtimeMs"]),
                    session_id: text(&t["sessionId"]).unwrap_or("").into(),
                    nested: t["nested"] == true,
                })
                .collect();
            let limits = ProjectLimits::default();
            let home = PathBuf::from(text(&a["home"]).unwrap_or("/nowhere"));
            let history = PathBuf::from(text(&a["history"]).unwrap_or("/nowhere"));
            TRANSCRIPTS.with_borrow_mut(|transcripts| {
                let sources = QuotaSources { home: &home, history_file: &history, files: &files, transcripts };
                project_quota::project_quota(&db, fake.clone(), &limits, sources, now)
            })
            .map_err(db_error)?
        }
        "money.quotaUse" => {
            let db = open(a)?;
            let files: Vec<project_calls::TranscriptFile> = a["files"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|t| project_calls::TranscriptFile {
                    path: PathBuf::from(text(&t["path"]).unwrap_or("")),
                    mtime_ms: f(&t["mtimeMs"]),
                    session_id: text(&t["sessionId"]).unwrap_or("").into(),
                    nested: t["nested"] == true,
                })
                .collect();
            let home = PathBuf::from(text(&a["home"]).unwrap_or("/nowhere"));
            let history = PathBuf::from(text(&a["history"]).unwrap_or("/nowhere"));
            let store = text(&a["storeDir"]).map(|d| DayStore::at(PathBuf::from(d)));
            let worktrees = fake.worktrees_root();
            let input = QuotaUseInput {
                now,
                zone: text(&a["zone"]).unwrap_or("UTC"),
                history_file: &history,
                files: &files,
                home: &home,
                worktrees_root: &worktrees,
                store: store.as_ref(),
                first_days: a["firstDays"].as_u64().map(|d| d as usize),
            };
            TRANSCRIPTS.with_borrow_mut(|transcripts| quota_use::quota_use(&db, fake.clone(), transcripts, &input))?
        }
        "money.quotaUseDays" => quota_use::parse_quota_use_days(a["raw"].as_str()).into(),
        "money.folders" => {
            let db = open(a)?;
            let home = PathBuf::from(text(&a["home"]).unwrap_or("/nowhere"));
            let resolver = project_quota::build_folder_resolver(&db, fake.clone(), &home, &fake.worktrees_root()).map_err(db_error)?;
            a["folders"].as_array().into_iter().flatten().filter_map(Value::as_str).map(|d| resolver.resolve(d).to_value()).collect::<Vec<_>>().into()
        }
        "money.limits" => {
            let db = open(a)?;
            let limits = ProjectLimits::default();
            let mut out = Vec::new();
            for step in a["steps"].as_array().into_iter().flatten() {
                let id = text(&step["id"]).unwrap_or("");
                if let Some(set) = step.get("set") {
                    let unit = text(&step["unit"]).and_then(LimitUnit::parse);
                    out.push(limits.set(&db, &*fake, id, set.as_f64(), unit).map_err(db_error)?.into());
                } else {
                    let all = limits.all(&db, &*fake, js::now_ms()).map_err(db_error)?;
                    out.push(json!({
                        "setting": limits.setting(&db, &*fake, id, js::now_ms()).map_err(db_error)?.to_value(),
                        "limit": all.by_project.get(id).map(|v| opt_num(*v)),
                        "unit": all.unit_of(id).as_str(),
                    }));
                }
            }
            out.into()
        }
        "money.cards" => {
            let db = open(a)?;
            let recorded: Vec<Value> = a["requests"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|r| {
                    let (method, path) = (text(&r[0]).unwrap_or(""), text(&r[1]).unwrap_or(""));
                    let outcome = ledger::record_card_request(&db, method, path, f(&r[2]), f(&r[3]));
                    let class = ledger::classify_card_request(method, path);
                    json!([
                        outcome.unwrap_or_default(),
                        class.map_or_else(|e| e.into(), |c| c.map_or(Value::Null, |c| c.to_value())),
                    ])
                })
                .collect();
            let lines: Vec<&str> = a["log"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            let filled = ledger::backfill_card_actions(&db, lines, f(&a["since"]))?;
            json!({ "recorded": recorded, "filled": filled, "actions": ledger::read_card_actions(&db, 0.0) })
        }
        "money.budget" => {
            let db = open(a)?;
            let coordinators = text(&a["coordinators"]).unwrap_or("");
            a["cases"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| {
                    json!([
                        budget::budget_folder_for_session(&db, &*fake, text(&c["sessionKey"]), text(&c["fallback"])),
                        budget::budget_folder_for_launch(
                            &db, &*fake, text(&c["sessionKey"]), text(&c["launcher"]), text(&c["target"]), coordinators,
                        ),
                        budget::is_coordinator_folder(text(&c["launcher"]), coordinators),
                        budget::is_agent_home(text(&c["launcher"])),
                    ])
                })
                .collect::<Vec<_>>()
                .into()
        }
        "money.hub" => {
            let db = open(a)?;
            let hub = HubBudget::default();
            let posts: Arc<Mutex<Vec<Value>>> = Arc::default();
            hub.configure(Some(Arc::new(FakeHub { answers: a["answers"].clone(), posts: posts.clone() })));
            hub.refresh(js::now_ms());
            let at = js::now_ms();
            let projects = hub.projects(at).unwrap_or_default();
            let mut steps = Vec::new();
            for step in a["steps"].as_array().into_iter().flatten() {
                let name = text(&step["name"]).unwrap_or("");
                let folder = text(&step["folder"]);
                steps.push(match text(&step["do"]).unwrap_or("") {
                    "allow" => hub_budget::allow_once(&db, name, f(&step["at"])).map(|()| Value::Null).map_err(db_error)?,
                    "raise" => hub_budget::raise_until(&db, name, f(&step["pct"]), f(&step["until"])).map(|()| Value::Null).map_err(db_error)?,
                    "stop" => hub_budget::leave_stopped(&db, name).map(|()| Value::Null).map_err(db_error)?,
                    "pass" => hub_budget::take_pass(Some(&db), name, f(&step["at"])).into(),
                    "seed" => hub.seed_chat_project(name).into(),
                    "weekEnd" => num(hub.week_end_ms(f(&step["at"]))),
                    "token" => hub.is_client_token(folder, at).into(),
                    _ => {
                        let over = hub.weekly_overrun(folder, at, Some(&db));
                        json!({
                            "project": hub.project_of_folder(folder, at).map(|p| p.to_value()),
                            "client": hub.is_client_folder(folder, at),
                            "over": over.as_ref().map(|p| p.to_value()),
                            "raise": over.as_ref().map(|p| num(hub_budget::suggested_raise_pct(p))),
                            "refusal": over.as_ref().map(hub_budget::weekly_budget_refusal),
                        })
                    }
                });
            }
            json!({
                "projects": projects.iter().map(|p| p.to_value()).collect::<Vec<_>>(),
                "steps": steps,
                "posts": *posts.lock().unwrap_or_else(|e| e.into_inner()),
            })
        }
        "money.turnCapture" => {
            let calls = live_calls(&a["liveCalls"]);
            json!({
                "turn": turn_capture::capture_provider_usage(&a["message"], &calls, text(&a["liveModel"]), text(&a["overrideModel"])).to_value(),
                "text": turn_capture::extract_final_text(&a["message"]),
            })
        }
        _ => return Err(format!("unknown money operation {op}")),
    })
}

/// `None`: the operation is not one of this area. A failure answers `{error}`.
pub fn call(op: &str, args: &Value) -> Option<Value> {
    if !op.starts_with("money.") {
        return None;
    }
    Some(run(op, args).unwrap_or_else(|error| json!({ "error": error })))
}
