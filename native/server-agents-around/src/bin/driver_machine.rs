//! Parity driver of the `machine` area: one JSON request per line on stdin, one
//! JSON answer per line on stdout. Used only by `parity-machine.test.ts`.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::Mutex;

use serde_json::{json, Map, Value};
use topics_server_agents_around::machine::{
    agent_bin_paths as bins, agent_env, broad_cwd, chrome_cookies as chrome, cli_bin, code_points, conditional_json, deletable_folders as folders,
    detect_agents, expand_home, file_tree, log_on_change, moondream_client as moondream, playwright_loader, protected_app_data as protected,
    runtime_state, upload_allowlist as upload,
};
use topics_server_agents_around::ports::{AgentBinSettings, ForeignBins, VisionReply, VisionTransport};

struct Settings(Mutex<Option<String>>);

impl AgentBinSettings for Settings {
    fn agent_bin_paths(&self) -> Option<String> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    fn set_agent_bin_paths(&self, value: Option<String>) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = value;
    }
}

struct Others(Value);
impl ForeignBins for Others {
    fn claude_bin(&self) -> Option<String> {
        opt(&self.0, "claude")
    }
    fn codex_bin(&self) -> Option<String> {
        opt(&self.0, "codex")
    }
    fn kimi_bin(&self) -> Option<String> {
        opt(&self.0, "kimi")
    }
    fn reset_bin_caches(&self) {}
}

#[derive(Default)]
struct Scripted {
    reply: Mutex<Value>,
    sent: Mutex<Value>,
}

impl VisionTransport for Scripted {
    fn post(&self, url: &str, headers: &[(&str, &str)], body: &str, _timeout_ms: u64) -> Result<VisionReply, String> {
        let headers: Map<String, Value> = headers.iter().map(|(k, v)| (k.to_string(), json!(v))).collect();
        *self.sent.lock().unwrap_or_else(|e| e.into_inner()) = json!({ "url": url, "headers": headers, "body": body });
        let reply = self.reply.lock().unwrap_or_else(|e| e.into_inner());
        match opt(&reply, "networkError") {
            Some(message) => Err(message),
            None => Ok(VisionReply { status: reply["status"].as_u64().unwrap_or(200) as u16, body: text(&reply, "body") }),
        }
    }
}

struct Password(String);
impl chrome::Keychain for Password {
    fn password(&self, _service: &str) -> Result<String, String> {
        Ok(self.0.clone())
    }
}

fn opt(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn text(v: &Value, key: &str) -> String {
    opt(v, key).unwrap_or_default()
}

fn list(v: &Value, key: &str) -> Vec<String> {
    v.get(key).and_then(Value::as_array).map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect()).unwrap_or_default()
}

fn env_of(v: &Value) -> impl Fn(&str) -> Option<String> {
    let map: HashMap<String, String> = v
        .get("env")
        .and_then(Value::as_object)
        .map(|o| o.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect())
        .unwrap_or_default();
    move |k: &str| map.get(k).cloned()
}

fn facts(v: &Value) -> folders::ErasableFolderFacts {
    folders::ErasableFolderFacts { home: opt(v, "home"), worktree_root: opt(v, "worktreeRoot") }
}

fn node(n: file_tree::FileNode) -> Value {
    let mut out = Map::new();
    out.insert("name".into(), n.name.into());
    out.insert("type".into(), n.kind.into());
    out.insert("path".into(), n.path.into());
    if let Some(size) = n.size {
        out.insert("size".into(), (size as u64).into());
    }
    if let Some(modified) = n.modified {
        out.insert("modified".into(), modified.into());
    }
    if let Some(children) = n.children {
        out.insert("children".into(), children.into_iter().map(node).collect());
    }
    Value::Object(out)
}

fn thrown(result: Result<Value, String>) -> Value {
    result.unwrap_or_else(|message| json!({ "thrown": message }))
}

fn answer(q: &Value) -> Value {
    let env = env_of(q);
    let settings = Settings(Mutex::new(opt(q, "raw")));
    match text(q, "op").as_str() {
        "expandHome" => json!(expand_home::expand_home_with(&text(q, "input"), &text(q, "home"))),
        "binPaths" => Value::Object(bins::read_agent_bin_paths(&settings)),
        "writeBinPath" => {
            bins::write_agent_bin_path(&settings, &text(q, "id"), opt(q, "path").as_deref());
            json!(settings.agent_bin_paths())
        }
        "which" => json!(cli_bin::which(&text(q, "name"), &env)),
        "resolve" => {
            let resolver = cli_bin::BinResolver::new(cli_bin::CliBinSpec {
                agent_id: "muse",
                binary: "topics-fake-cli-xyz",
                env_var: "TOPICS_TEST_FAKE_CLI_BIN",
                windows_dirs: Vec::new(),
                posix_paths: list(q, "posixPaths"),
            });
            json!(resolver.resolve(&settings, &env))
        }
        "detect" => {
            let detector = detect_agents::AgentDetector::new(&env);
            detector.detect_agents(&settings, &Others(q["others"].clone()), &env).iter().map(detect_agents::AgentPresence::to_json).collect()
        }
        "agentEnv" => Value::Object(agent_env::agent_base_env(&env)),
        "preload" => json!(agent_env::pw_preload_path(&env)),
        "broad" => json!(broad_cwd::is_broad_cwd(&text(q, "cwd"), &text(q, "home"))),
        "clientPath" => {
            let projects = list(q, "projects");
            let in_project = |p: &str| projects.iter().any(|known| known == p).then(|| p.to_owned());
            json!(broad_cwd::is_client_project_path_accepted(&text(q, "cwd"), &in_project, &text(q, "home")))
        }
        "judge" => match folders::judge_erasable_folder(&text(q, "raw"), &facts(q)) {
            Ok(folder) => json!({ "folder": folder }),
            Err(refusal) => json!({ "refusal": refusal }),
        },
        "normalize" => json!(folders::normalize_erasable_folders(&text(q, "raw"), &facts(q))),
        "split" => json!(folders::split_erasable_folders(opt(q, "raw").as_deref())),
        "widens" => json!(folders::widens_erasable_folders(opt(q, "prev").as_deref(), opt(q, "next").as_deref())),
        "protected" => {
            let (dir, root, home) = (text(q, "dir"), text(q, "root"), text(q, "home"));
            json!({
                "walk": protected::is_protected_from_walk(&dir, &root, &home),
                "root": protected::is_protected_root(&dir, &root, &home),
                "reaches": protected::reaches_protected_app_data(&dir, &home),
                "excludes": protected::protected_dir_excludes(&dir, &home),
            })
        }
        "tree" => file_tree::walk_file_tree(&text(q, "root"), q["depth"].as_u64().unwrap_or(1) as u32, &text(q, "home")).into_iter().map(node).collect(),
        "slowLog" => {
            let log = file_tree::FileTreeSlowLog::default();
            q["calls"].as_array().into_iter().flatten().filter_map(|c| log.line(c[0].as_f64()?, c[1].as_f64()?)).collect::<Vec<_>>().into()
        }
        "uploadRoots" => json!(upload::upload_allowed_roots(&upload::UploadRootsInput {
            media_dirs: list(q, "mediaDirs"),
            uploads_dir: opt(q, "uploadsDir"),
            project_paths: list(q, "projectPaths"),
            extra_roots: list(q, "extraRoots"),
        })),
        "uploadCheck" => match upload::check_upload_path(&text(q, "path"), &list(q, "roots")) {
            Ok(()) => json!({ "ok": true }),
            Err(error) => json!({ "ok": false, "error": error }),
        },
        "extraRoots" => json!(upload::parse_extra_roots(opt(q, "raw").as_deref())),
        "migrate" => {
            let mut lines = Vec::new();
            let moved = runtime_state::migrate_root_state_files(&text(q, "dir"), &mut |line| lines.push(line));
            json!({ "moved": moved, "lines": lines })
        }
        "changeLog" => {
            let mut logger = log_on_change::ChangeLogger::new(q["heartbeat"].as_f64().unwrap_or(log_on_change::HEARTBEAT_MS));
            let lines: Vec<String> = q["calls"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| logger.log(c[0].as_str()?, c[1].as_str(), c[2].as_f64()?).map(str::to_owned))
                .collect();
            json!(lines)
        }
        "cut" => {
            let (s, n) = (text(q, "s"), q["n"].as_u64().unwrap_or(0) as usize);
            json!([code_points::slice_code_points(&s, n), code_points::head_units(&s, n), code_points::tail_units(&s, n)])
        }
        "conditional" => {
            let out = conditional_json::conditional_json(opt(q, "inm").as_deref(), text(q, "body"));
            let headers: Map<String, Value> = out.headers.iter().map(|(k, v)| (k.to_ascii_lowercase(), json!(v))).collect();
            json!({ "status": out.status, "headers": headers, "body": out.body.unwrap_or_default() })
        }
        "manifest" => {
            let (package, lock) = playwright_loader::browser_deps_manifest();
            json!({ "packageJson": package, "lockText": lock })
        }
        "playwrightEntry" => json!(playwright_loader::installed_entry(Path::new(&text(q, "dir"))).map(|p| p.to_string_lossy().into_owned())),
        "cookieList" => thrown(chrome::list_chrome_cookie_hosts(&list(q, "domains"), &text(q, "profile"), opt(q, "browser").as_deref(), &text(q, "home"))),
        "cookieDecrypt" => thrown(chrome::decrypt_chrome_cookies(
            &list(q, "domains"),
            &text(q, "profile"),
            opt(q, "browser").as_deref(),
            &text(q, "home"),
            &Password(text(q, "password")),
        )),
        "cookieScan" => chrome::scan_all_browsers_dry_run(&list(q, "domains"), opt(q, "profile").as_deref(), &text(q, "home")),
        "moondream" => {
            let client = moondream::Moondream::default();
            let transport = Scripted::default();
            q["steps"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|step| {
                    *transport.reply.lock().unwrap_or_else(|e| e.into_inner()) = step["reply"].clone();
                    *transport.sent.lock().unwrap_or_else(|e| e.into_inner()) = Value::Null;
                    let context = text(step, "contextId");
                    let out = match text(step, "kind").as_str() {
                        "point" => {
                            let size = |k: &str| step["viewport"][k].as_f64().unwrap_or(0.0);
                            let viewport = moondream::Viewport { width: size("width"), height: size("height") };
                            thrown(client.point_object(&transport, &env, &context, &text(step, "imageBase64"), &text(step, "description"), &viewport, opt(step, "mime").as_deref()))
                        }
                        "describe" => thrown(client.describe_image(
                            &transport,
                            &env,
                            &context,
                            &text(step, "imageBase64"),
                            opt(step, "question").as_deref(),
                            opt(step, "length").as_deref(),
                            opt(step, "mime").as_deref(),
                        )),
                        _ => {
                            client.reset_counter(&context);
                            Value::Null
                        }
                    };
                    let sent = transport.sent.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    json!({ "out": out, "sent": sent })
                })
                .collect()
        }
        "clamp" => json!(moondream::clamp_vision_text(&text(q, "raw"), q["max"].as_u64().map_or(moondream::VISION_TEXT_MAX_CHARS, |m| m as usize))),
        "visionMessage" => json!(moondream::vision_api_error_message(q["status"].as_u64().unwrap_or(0) as u16, &text(q, "tool"))),
        other => json!({ "unknownOp": other }),
    }
}

fn main() {
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let reply = serde_json::from_str::<Value>(&line).map_or(Value::Null, |q| answer(&q));
        let mut out = std::io::stdout().lock();
        if writeln!(out, "{reply}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
