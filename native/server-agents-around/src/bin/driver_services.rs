//! Drives the services area from the parity test: one JSON call per line on
//! stdin, one JSON answer per line on stdout. It is not a server.

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde_json::{json, Map, Value};
use topics_server_agents_around::ports::*;
use topics_server_agents_around::services::*;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn opt(v: &Value) -> Option<&str> {
    v.as_str()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

fn pairs(v: &Value) -> Vec<(String, String)> {
    v.as_array().into_iter().flatten().map(|p| (text(&p[0]).to_owned(), text(&p[1]).to_owned())).collect()
}

fn env(v: &Value) -> HashMap<String, String> {
    v.as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect()
}

struct NoAgent;
impl AgentAuth for NoAgent {
    fn agent_auth_ok(&self, _: &[(String, String)]) -> bool {
        false
    }
}

struct Grammar;
impl CreatedByGrammar for Grammar {
    fn parse_created_by(&self, value: &str) -> Option<String> {
        let v = value.trim();
        let named = v.strip_prefix("agent:").or_else(|| v.strip_prefix("cron:")).is_some_and(|n| {
            let mut chars = n.chars();
            chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
                && n.len() <= 64
                && chars.all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        });
        (named || v == "human").then(|| v.to_owned())
    }
    fn human(&self) -> String {
        "human".into()
    }
    fn api_caller(&self) -> String {
        "agent:api".into()
    }
}

/// Answers of the shared validator, computed by the test.
struct Validation<'a>(&'a Value);
impl EndpointValidation for Validation<'_> {
    fn validate(&self, input: &Value) -> Option<Value> {
        self.0.as_array()?.iter().find(|p| &p[0] == input).map(|p| p[1].clone()).filter(|v| !v.is_null())
    }
}

struct Writer;
impl AtomicWrite for Writer {
    fn write_file_atomic(&self, path: &Path, data: &[u8], mode: u32) -> io::Result<()> {
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, data)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode))?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        std::fs::rename(tmp, path)
    }
}

struct Modes;
impl MergeModes for Modes {
    fn is_merge_mode(&self, v: &str) -> bool {
        v == "accorpa" || v == "separa"
    }
}

struct Board<'a> {
    spec: &'a Value,
    notes: RefCell<Vec<String>>,
}
impl SightBoard for Board<'_> {
    fn delegates_sight_ok(&self, _: &str) -> bool {
        self.spec["enabled"] == true
    }
    fn has_review_note(&self, _: &str, _: &str, marker: &str) -> bool {
        self.notes.borrow().iter().any(|n| n.contains(marker))
    }
    fn add_review_note(&self, _: &str, _: &str, content: &str) {
        self.notes.borrow_mut().push(content.to_owned());
    }
    fn has_delegated_sight_ok(&self, _: &str, _: &str) -> bool {
        self.spec["ok"] == true
    }
}

struct Names<'a>(&'a Value);
impl private_endpoint_url::AddressResolver for Names<'_> {
    fn lookup(&self, host: &str) -> Result<Vec<(String, u8)>, String> {
        let found = self.0[host].as_array().ok_or("ENOTFOUND")?;
        Ok(found.iter().map(|a| (text(&a[0]).to_owned(), a[1].as_u64().unwrap_or(4) as u8)).collect())
    }
}

struct Hops<'a> {
    hops: &'a Value,
    seen: RefCell<Vec<Value>>,
}
impl private_endpoint_url::EndpointFetch for Hops<'_> {
    type Body = ();
    fn fetch(&self, url: &str, r: &private_endpoint_url::EndpointRequest) -> Result<private_endpoint_url::EndpointResponse<()>, String> {
        let at = self.seen.borrow().len();
        let mut names: Vec<String> = r.headers.iter().map(|h| h.0.to_ascii_lowercase()).collect();
        names.sort();
        self.seen.borrow_mut().push(json!([url, names]));
        let hop = &self.hops[at];
        Ok(private_endpoint_url::EndpointResponse {
            status: hop[0].as_u64().unwrap_or(200) as u16,
            location: opt(&hop[1]).map(str::to_owned),
            body: (),
        })
    }
}

struct Rules<'a>(&'a Value);
impl FreeModelRules for Rules<'_> {
    fn is_free_task_model(&self, _: Option<&str>) -> bool {
        self.0["free"] == true
    }
    fn count_free_gate_rejections(&self, _: &[Option<String>]) -> usize {
        0
    }
    fn free_gate_outcome(&self, _: Option<&free_gate::FreeGateVerdict>, _: usize) -> FreeGateOutcome {
        let o = &self.0["outcome"];
        FreeGateOutcome {
            pass: o["pass"] == true,
            comments: strings(&o["comments"]),
            fallback_model: o.as_object().and_then(|o| o.get("fallbackModel")).map(|m| opt(m).map(str::to_owned)),
        }
    }
}

#[derive(Default)]
struct Writes(RefCell<Vec<Value>>);
impl FreeGateBoard for Writes {
    fn add_comment(&self, _: &str, content: &str) -> Result<(), String> {
        self.0.borrow_mut().push(json!(["comment", content]));
        Ok(())
    }
    fn set_model(&self, _: &str, model: Option<&str>) -> Result<(), String> {
        self.0.borrow_mut().push(json!(["model", model]));
        Ok(())
    }
}

struct Runtimes<'a> {
    spec: &'a Value,
    asked: RefCell<Vec<Value>>,
}
impl PaidRuntimes for Runtimes<'_> {
    fn diff(&self, _: &str) -> Result<String, String> {
        Ok(text(&self.spec["diff"]).to_owned())
    }
    fn billed_verifiers(&self) -> Vec<(String, Option<String>)> {
        ["claude-code", "topics", "codex"].iter().map(|p| (p.to_string(), None)).collect()
    }
    fn is_held(&self, p: &str) -> bool {
        strings(&self.spec["held"]).iter().any(|h| h == p)
    }
    fn is_connected(&self, p: &str) -> bool {
        !self.spec["answers"][p].is_null()
    }
    fn complete(&self, p: &str, _: Option<&str>, prompt: &str, _: u64) -> Result<String, String> {
        self.asked.borrow_mut().push(json!([p, prompt]));
        opt(&self.spec["answers"][p]["content"]).map(str::to_owned).ok_or_else(|| "boom".into())
    }
}

struct Git(String);
fn git(cwd: &str, args: &[&str]) -> Result<GitOutput, String> {
    let out = std::process::Command::new("git").arg("-C").arg(cwd).args(args).output().map_err(|e| e.to_string())?;
    Ok(GitOutput {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}
impl MainPushRepo for Git {
    fn git(&self, cwd: &str, args: &[&str]) -> Result<GitOutput, String> {
        git(cwd, args)
    }
    fn integration_branch(&self, _: &str) -> Result<String, String> {
        Ok("main".into())
    }
    fn publish_main_disabled(&self, _: &str) -> Result<bool, String> {
        Ok(false)
    }
    fn queue_mode(&self, _: &str) -> Result<QueueMode, String> {
        match self.0.as_str() {
            "on" => Ok(QueueMode::On),
            "off" => Ok(QueueMode::Off),
            "throw" => Err("no answer".into()),
            _ => Ok(QueueMode::Unknown),
        }
    }
}

struct Check(Value);
impl WorkRefRunner for Check {
    fn git(&self, cwd: &Path, args: &[&str]) -> GitOutput {
        git(&cwd.to_string_lossy(), args).unwrap_or(GitOutput { code: -1, stdout: String::new(), stderr: String::new() })
    }
    fn git_write(&self, cwd: &Path, args: &[&str]) -> GitOutput {
        self.git(cwd, args)
    }
    fn spec_flow_cli(&self) -> Option<PathBuf> {
        Some("cli".into())
    }
    fn run_check(&self, _: &Path, _: &Path, _: &str) -> work_ref_gate::BoundedOutput {
        work_ref_gate::BoundedOutput {
            exit_code: self.0["code"].as_i64().map(|c| c as i32),
            stderr: text(&self.0["output"]).to_owned(),
            ..Default::default()
        }
    }
}

struct Shot;
impl Shooter for Shot {
    fn shoot(&self, url: &str, out: &Path) -> Result<(), String> {
        if url.contains("broken") {
            return Err("no page".into());
        }
        std::fs::write(out, "png").map_err(|e| e.to_string())
    }
}

#[derive(Default)]
struct State {
    probes: url_probe_cache::UrlProbeCache,
    proxies: Vec<egress_proxy::EgressProxy>,
}

fn audit_json(a: &mac_bridge::AuditLine) -> Value {
    let mut out = json!({"cardId": a.card_id, "action": a.action, "target": a.target, "bytes": a.bytes});
    if let Some(reason) = &a.reason {
        out["reason"] = json!(reason);
    }
    out
}

fn bridge(c: &Value) -> Result<mac_bridge::BridgeConfig, String> {
    let env = env(&c["env"]);
    let extra = strings(&c["extraRoots"]);
    let secret = text(&c["secret"]).as_bytes().to_vec();
    mac_bridge::bridge_config(mac_bridge::BridgeOptions { env: &env, home: text(&c["home"]), extra_roots: &extra, secret: Some(secret) })
}

fn places(p: Result<channel_place::Places, String>) -> Result<Value, String> {
    Ok(Value::Array(p?.into_iter().map(|(k, v)| json!([k, v.to_json()])).collect()))
}

fn verdict(v: Option<free_gate::FreeGateVerdict>) -> Value {
    v.map_or(Value::Null, |v| json!({"approve": v.approve, "reason": v.reason}))
}

fn host_step(r: &mut native_dom_host::DomHostRegistry, step: &Value, sent: &std::sync::Arc<std::sync::Mutex<Vec<Value>>>) -> Result<Value, String> {
    let c = text(&step["ctx"]);
    let owner = step["owner"].as_u64().unwrap_or(0);
    Ok(match text(&step["op"]) {
        "declare" => {
            let into = sent.clone();
            r.declare(c, owner, Box::new(move |cmd| into.lock().map(|mut s| s.push(cmd.to_json())).is_ok()));
            Value::Null
        }
        "withdraw" => json!(r.withdraw(c, owner)),
        "isHosting" => json!(r.is_hosting(c)),
        "isHost" => json!(r.is_host(c, owner)),
        "isSharing" => json!(r.is_sharing(c)),
        "setSharing" => {
            r.set_sharing(c, step["on"] == true);
            Value::Null
        }
        "setWanted" => {
            r.set_wanted(c, step["on"] == true);
            Value::Null
        }
        "bootstrap" => Value::Array(r.bootstrap(c)),
        "ingest" => Value::Array(r.ingest(c, owner, step["events"].as_array().cloned().unwrap_or_default())),
        "notePage" => {
            let p = &step["page"];
            let page = native_dom_host::HostPage {
                url: text(&p["url"]).to_owned(),
                title: opt(&p["title"]).map(str::to_owned),
                can_go_back: p["canGoBack"].as_bool(),
                can_go_forward: p["canGoForward"].as_bool(),
            };
            json!(r.note_page(c, owner, page))
        }
        "page" => r.page(c).map_or(Value::Null, |p| p.to_json()),
        "command" => json!(r.command(c, &native_dom_host::HostCommand::DomSnapshot)),
        other => return Err(format!("no op {other}")),
    })
}

fn call(state: &mut State, a: &Value) -> Result<Value, String> {
    let io = |e: io::Error| e.to_string();
    let sql = |e: rusqlite::Error| e.to_string();
    let open = |p: &Value| Connection::open(text(p)).map_err(sql);
    Ok(match text(&a["fn"]) {
        "ipv4ToInt" => json!(ipv6::ipv4_to_int(text(&a["ip"]))),
        "ipv6Groups" => json!(ipv6::ipv6_groups(text(&a["ip"]))),
        "forbidden4" => json!(private_endpoint_url::is_forbidden_endpoint_ipv4(text(&a["ip"]))),
        "forbidden6" => json!(private_endpoint_url::is_forbidden_endpoint_ipv6(text(&a["ip"]))),
        "checkEndpointUrl" => match private_endpoint_url::check_endpoint_url(text(&a["url"]), &Names(&a["names"])) {
            Ok(url) => json!({"ok": true, "url": url.as_str()}),
            Err(error) => json!({"ok": false, "error": error}),
        },
        "fetchChecked" => {
            let hops = Hops { hops: &a["hops"], seen: Default::default() };
            let request = private_endpoint_url::EndpointRequest { method: "GET".into(), headers: pairs(&a["headers"]), body: None };
            let out = private_endpoint_url::fetch_checked_endpoint(text(&a["url"]), request, &Names(&a["names"]), &hops);
            let result = match out {
                Ok(r) => json!(r.status),
                Err(private_endpoint_url::EndpointError::Refused(m)) => json!(m),
                Err(private_endpoint_url::EndpointError::Fetch(m)) => json!(m),
            };
            json!({"result": result, "seen": *hops.seen.borrow()})
        }
        "isUnreachable" => json!(dom_resource_rewrite::is_viewer_unreachable_host(text(&a["host"]))),
        "rewrite" => {
            let ctx = text(&a["ctx"]);
            let mut event = a["event"].clone();
            dom_resource_rewrite::rewrite_dom_event_resources(ctx, &mut event);
            let token = dom_resource_rewrite::dom_resource_token(ctx);
            json!(event.to_string().replace(&token, "TOKEN"))
        }
        "markdown" => {
            let page = html_to_markdown::html_to_markdown(text(&a["html"]), opt(&a["base"]));
            json!({"title": page.title, "markdown": page.markdown})
        }
        "parseConnect" => json!(egress_proxy::parse_connect_target(text(&a["line"])).map(|(h, p)| json!({"host": h, "port": p}))),
        "interleave" => {
            let addrs: Vec<(String, u8)> =
                a["addrs"].as_array().into_iter().flatten().map(|x| (text(&x["address"]).to_owned(), x["family"].as_u64().unwrap_or(4) as u8)).collect();
            json!(egress_proxy::interleave_families(&addrs))
        }
        "egressEnv" => {
            let out: Map<String, Value> =
                egress_proxy::egress_proxy_env(text(&a["url"]), &env(&a["env"])).into_iter().map(|(k, v)| (k.to_owned(), v.into())).collect();
            Value::Object(out)
        }
        "startProxy" => {
            let proxy = egress_proxy::start_egress_proxy(Default::default()).map_err(io)?;
            let url = proxy.url.clone();
            state.proxies.push(proxy);
            json!(url)
        }
        "parseHostFrame" => native_dom_host::parse_host_frame(&a["raw"]).map_or(Value::Null, |f| f.to_json()),
        "registry" => {
            let sent = Default::default();
            let mut r = native_dom_host::DomHostRegistry::new(a["max"].as_u64().unwrap_or(4000) as usize);
            let mut out = Vec::new();
            for step in a["steps"].as_array().into_iter().flatten() {
                out.push(host_step(&mut r, step, &sent)?);
            }
            let sent = sent.lock().map(|s| s.clone()).unwrap_or_default();
            json!({"out": out, "sent": sent})
        }
        "createdBy" => {
            let headers = pairs(&a["headers"]);
            let body = a.get("body").filter(|b| !b.is_null());
            json!({
                "by": created_by::resolve_created_by(&headers, body, &NoAgent, &Grammar),
                "ui": created_by::is_interface_request(&headers, &NoAgent),
                "source": created_by::resolve_created_source(&headers, body.and_then(Value::as_object)),
            })
        }
        "knownTopic" => json!(created_by::known_topic_id(&open(&a["db"])?, a.get("value"))),
        "wideRows" => {
            let db = open(&a["db"])?;
            let mut statement = db.prepare(text(&a["sql"])).map_err(sql)?;
            json!(wide_rows::all_wide_rows(&mut statement, []).map_err(sql)?)
        }
        "readKey" | "saveKey" => {
            use api_provider_credentials::*;
            let name = if a["name"] == "claude" { ApiProviderName::Claude } else { ApiProviderName::Openai };
            let root = Path::new(text(&a["root"]));
            if a["fn"] == "readKey" {
                json!(read_api_provider_key(name, root, &env(&a["env"])))
            } else {
                save_api_provider_key(name, text(&a["key"]), root)?;
                Value::Null
            }
        }
        "endpoints" => {
            let store = direct_endpoint_store::DirectEndpointStore {
                root: Path::new(text(&a["root"])),
                validation: &Validation(&a["validation"]),
                writer: &Writer,
            };
            match text(&a["op"]) {
                "list" => json!(store.list()),
                "get" => json!(store.get(text(&a["id"]))),
                "save" => json!(store.save(a["endpoint"].clone()).map_err(io)?),
                "delete" => json!(store.delete(text(&a["id"])).map_err(io)?),
                "readSecret" => json!(store.read_secret(text(&a["id"]))),
                "writeSecret" => {
                    store.write_secret(text(&a["id"]), text(&a["token"])).map_err(io)?;
                    Value::Null
                }
                _ => {
                    store.delete_secret(text(&a["id"])).map_err(io)?;
                    Value::Null
                }
            }
        }
        "places" => places(channel_place::read_channel_places(Path::new(text(&a["path"]))))?,
        "placesById" => places(channel_place::read_channel_places_by_id(Path::new(text(&a["path"]))))?,
        "placeOf" => json!(channel_place::channel_place_of(text(&a["name"]), Path::new(text(&a["path"])))?.map(|p| p.to_json())),
        "family" => Value::Array(
            project_family_rows::load_family_rows(&open(&a["db"])?, &Modes)
                .into_iter()
                .map(|r| {
                    let mut out = json!({"id": r.id, "path": r.path, "archived": r.archived, "parentId": r.parent_id, "mergeMode": r.merge_mode});
                    if let Some(name) = r.name {
                        out["name"] = json!(name);
                    }
                    out
                })
                .collect(),
        ),
        "sightList" => Value::Array(
            sight_ok_delegation::list_delegated_sight_approvals(&open(&a["db"])?, text(&a["project"]))
                .map_err(sql)?
                .into_iter()
                .map(|r| json!({"taskId": r.task_id, "text": r.text, "note": r.note, "at": r.at}))
                .collect(),
        ),
        "sightTrace" => {
            let board = Board { spec: a, notes: Default::default() };
            let delegation = sight_ok_delegation::sight_delegation_for(&board, "p", "t");
            for d in a["traces"].as_array().into_iter().flatten() {
                delegation.trace(&DelegatedSightOk {
                    verdict_id: opt(&d["verdictId"]).map(str::to_owned),
                    reviewer: text(&d["reviewer"]).to_owned(),
                    proofs: strings(&d["proofs"]),
                });
            }
            let now = sight_ok_delegation::sight_delegated_now(&board, "p", "t");
            let notes = board.notes.borrow().clone();
            json!({"enabled": delegation.enabled, "now": now, "notes": notes})
        }
        "probe" => {
            let out = state.probes.probe_url(text(&a["url"]), a["now"].as_u64().unwrap_or(0), &url_probe_cache::HeadProbe)?;
            json!(if out.status == url_probe_cache::UrlProbeStatus::Live { "live" } else { "dead" })
        }
        "freePrompt" => json!(free_gate::free_gate_prompt(text(&a["title"]), opt(&a["description"]), text(&a["diff"]))),
        "freeAnswer" => verdict(free_gate::parse_free_gate_answer(text(&a["text"]))),
        "freeRun" => {
            let writes = Writes::default();
            let task = free_gate::FreeGateTask { id: "t".into(), text: "x".into(), description: None, model: None };
            let verify = |_: &str, _: &str, _: &str, _: Option<&str>| Ok(None);
            let out = free_gate::run_free_gate(&task, &[], a["checksOk"] == true, "/", &Rules(a), &writes, &verify)?;
            let mut result = json!({"pass": out.pass, "applies": out.applies});
            if let Some(reason) = out.reason {
                result["reason"] = json!(reason);
            }
            let writes = writes.0.borrow().clone();
            json!({"result": result, "writes": writes})
        }
        "billed" => {
            let runtimes = Runtimes { spec: a, asked: Default::default() };
            let got = free_gate::billed_free_gate_verdict(&runtimes, "/", text(&a["title"]), None)?;
            let asked = runtimes.asked.borrow().clone();
            json!({"verdict": verdict(got), "asked": asked})
        }
        "pushMain" => match main_on_origin::push_main_to_origin(&Git(text(&a["queue"]).to_owned()), text(&a["repo"]), None)? {
            main_on_origin::MainPush::Ok { pushed } => json!({"ok": true, "pushed": pushed}),
            main_on_origin::MainPush::Failed { reason } => json!({"ok": false, "reason": reason}),
        },
        "workRef" => json!(work_ref_gate::work_ref_refusal(&Check(a.clone()), Path::new(text(&a["dir"])))),
        "workRefBranch" => {
            json!(work_ref_gate::work_ref_refusal_for_branch(&Check(a.clone()), Path::new(text(&a["repo"])), text(&a["branch"])).map_err(io)?)
        }
        "denied" => json!(mac_bridge::is_denied(text(&a["path"]))),
        "bridgePath" => match mac_bridge::check_bridge_path(&bridge(&a["cfg"])?, text(&a["asked"]), &strings(&a["extra"])) {
            Ok(real) => json!({"ok": true, "real": real}),
            Err(reason) => json!({"ok": false, "reason": reason}),
        },
        "issueToken" => json!(mac_bridge::issue_card_token(&bridge(&a["cfg"])?, text(&a["card"]), a["now"].as_f64().unwrap_or(0.0), a["end"].as_f64())),
        "verifyToken" => {
            let now = a["now"].as_f64().unwrap_or(0.0);
            let live = a["live"] != false;
            match mac_bridge::verify_card_token(&bridge(&a["cfg"])?, opt(&a["token"]), text(&a["card"]), now, &|_| live) {
                Ok(()) => json!({"status": 200}),
                Err(reason) => json!({"status": 401, "reason": reason}),
            }
        }
        "cardOfToken" => json!(mac_bridge::card_of_token(opt(&a["token"]))),
        "cited" => json!({
            "attachments": mac_bridge::cited_card_attachments(text(&a["text"])),
            "paths": mac_bridge::cited_mac_paths(text(&a["text"])),
            "covers": mac_bridge::bridge_covers(&bridge(&a["cfg"])?, opt(&a["text"]), None, None, &[]),
            "requests": mac_bridge::parse_bridge_requests(text(&a["text"]))
                .into_iter()
                .map(|r| json!({"action": "screenshot", "token": r.token, "url": r.url}))
                .collect::<Vec<_>>(),
        }),
        "pack" => {
            let mut lines = Vec::new();
            let mut notes = Vec::new();
            let pack = mac_bridge::build_pack(
                &bridge(&a["cfg"])?,
                "c",
                opt(&a["text"]),
                None,
                &mut |l| {
                    notes.push(mac_bridge::audit_note(&l));
                    lines.push(audit_json(&l));
                },
                &[],
            )
            .map_err(io)?;
            json!({"pack": pack, "audit": lines, "notes": notes, "instructions": mac_bridge::bridge_instructions("TK")})
        }
        "isPrivate" => json!(mac_bridge::is_private_host(text(&a["host"]))),
        "actions" => {
            let mut actions = mac_bridge::BridgeActions::new(bridge(&a["cfg"])?, text(&a["outDir"]));
            let mut lines = Vec::new();
            let mut out = Vec::new();
            for r in a["requests"].as_array().into_iter().flatten() {
                let request = mac_bridge::BridgeRequest { token: text(&r["token"]).to_owned(), url: text(&r["url"]).to_owned() };
                let got = actions.handle(text(&a["card"]), &request, 5.0, &|_| true, &Shot, &mut |l| lines.push(audit_json(&l)));
                out.push(match got {
                    mac_bridge::ActionResult::Shot { media, note } => json!({"status": 200, "media": media, "note": note}),
                    mac_bridge::ActionResult::Refused { status, note } => json!({"status": status, "note": note}),
                });
            }
            let owns: Vec<bool> = strings(&a["owns"]).iter().map(|p| actions.owns_media(p)).collect();
            json!({"out": out, "audit": lines, "owns": owns})
        }
        other => return Err(format!("no function {other}")),
    })
}

fn main() -> io::Result<()> {
    let mut state = State::default();
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let asked: Value = serde_json::from_str(&line?)?;
        let reply = match call(&mut state, &asked) {
            Ok(value) => json!({"ok": value}),
            Err(error) => json!({"err": error}),
        };
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    state.proxies.iter().for_each(egress_proxy::EgressProxy::close);
    Ok(())
}
