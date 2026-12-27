//! A `browser_*` tool call by name (`server/browser-tool-dispatcher.ts`): in the
//! native pane when one serves the context, on the engine otherwise. `Err` is an
//! input nobody could run; a run that failed answers `{error}`.

use std::path::Path;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Map, Value};

use crate::engine::ShotOptions;
use crate::tools::{self, Act, Answer, Lock};
use crate::{async_trait, resolve_agent_nav_url, states, Deps};

const STATUS_JS: &str = "JSON.stringify({url:location.href,title:document.title,viewport:{width:Math.round(innerWidth),height:Math.round(innerHeight)},loading:document.readyState!=='complete'})";
const UPLOAD_JS: &str = include_str!("../../server-browser/page-js/upload.js");
const VERIFY_JS: &str = include_str!("../../server-browser/page-js/verify.js");

const UPLOAD_MAX_BYTES: u64 = 25 * 1024 * 1024;
const VERIFY_LOAD: Duration = Duration::from_secs(15);
const ALL_BROWSERS: &str = "all";

/// What the tools reach of the computer, beyond the browser itself.
#[async_trait]
pub trait Computer: Send + Sync {
    /// May `browser_upload` read this file? The path has its symlinks resolved.
    fn check_upload(&self, real_path: &str) -> Result<(), String>;
    /// The importable hosts of a browser's cookie store: no prompt, no values.
    async fn cookie_hosts(&self, domains: Vec<String>, profile: String, browser: Option<String>) -> Answer;
    /// The browsers that hold cookies for the domains, the best one first.
    async fn cookie_browsers(&self, domains: Vec<String>, profile: Option<String>) -> Vec<Value>;
    /// The cookies of the domains in the clear: the Keychain prompt is the consent.
    async fn cookies(&self, domains: Vec<String>, profile: String, browser: Option<String>) -> Answer;
}

/// Runs the call where the context lives now.
pub async fn dispatch<'a>(deps: &'a Deps<'a>, computer: &dyn Computer, tool: &str, mut args: Value, id: &'a str) -> Answer {
    deps.engine.set_agent_action(id, &describe_action(tool, &args));
    let native = deps.panes.is_delegated(id);
    // One rule on where a pane may go, before anybody knows which pane it is. A
    // native pane has an origin of its own: it gets the relative reference.
    if matches!(tool, "browser_open" | "browser_verify") {
        if let Some(url) = args["url"].as_str() {
            args["url"] = resolve_agent_nav_url(url, tool, native, deps.local_files, allow_all_schemes())?.into();
        }
    }
    if tool == "browser_upload" {
        let file = match read_upload(computer, &args) {
            Ok(file) => file,
            Err(error) => return Ok(json!({ "error": error })),
        };
        return if native { deps.panes.delegate_op(id, tool, file).await } else { upload(deps, id, &file).await };
    }
    if native {
        return in_the_pane(deps, computer, tool, args, id).await;
    }
    on_the_engine(deps, computer, tool, &args, id).await
}

/// The schemes an agent may open, as `resolve_agent_nav_url` judges them.
pub fn allow_all_schemes() -> bool {
    std::env::var("BROWSER_ALLOW_ALL_SCHEMES").is_ok_and(|v| v == "1")
}

fn failed(answer: &Value) -> bool {
    !answer.is_object() || answer.get("error").is_some()
}

async fn in_the_pane<'a>(deps: &'a Deps<'a>, computer: &dyn Computer, tool: &str, args: Value, id: &'a str) -> Answer {
    match tool {
        // The pane has no vision and no disk: the server asks it for the pixels.
        "browser_read_screen" | "browser_point" => pane_vision(deps, tool, &args, id).await,
        "browser_screenshot" => pane_screenshot(deps, id).await,
        "browser_verify" => {
            let mut verified = deps.panes.delegate_op(id, tool, args).await?;
            if failed(&verified) {
                return Ok(verified);
            }
            let shot = pane_screenshot(deps, id).await.ok().filter(|s| !failed(s));
            if let Some(fields) = verified.as_object_mut() {
                fields.shift_remove("screenshot");
                fields.extend(shot.map(|s| ("screenshot".to_string(), s)));
            }
            Ok(verified)
        }
        // The snapshot is a success even when the picture is lost.
        "browser_observe" if args["screenshot"] == true => {
            let mut observed = deps.panes.delegate_op(id, tool, args).await?;
            if !failed(&observed) {
                if let Some(path) = pane_screenshot(deps, id).await.ok().filter(|s| s["path"].is_string()).map(|s| s["path"].clone()) {
                    observed["screenshot_path"] = path;
                    // The boxes of the web pane are not drawn on this one.
                    observed["screenshot_boxes"] = false.into();
                }
            }
            Ok(observed)
        }
        "browser_save_state" => {
            let handle = tools::required_handle(tool, args["handle"].as_str())?;
            let state = deps.panes.delegate_op(id, tool, json!({})).await?;
            if state.is_object() && state.get("error").is_some() {
                return Ok(state);
            }
            if !state["cookies"].is_array() {
                return Ok(json!({ "error": "browser_save_state failed: native pane returned a malformed state" }));
            }
            let origins = if state["origins"].is_array() { state["origins"].clone() } else { json!([]) };
            let state = json!({ "cookies": state["cookies"], "origins": origins });
            let local_storage = states::save(deps, &handle, &state)?;
            Ok(tools::saved(&handle, &state, local_storage))
        }
        "browser_load_state" => tools::load_state_in_the_pane(deps, id, args["handle"].as_str(), external(&args)).await,
        "browser_import_chrome" => import_into_the_pane(deps, computer, &args, id).await,
        _ => deps.panes.delegate_op(id, tool, args).await,
    }
}

async fn on_the_engine<'a>(deps: &'a Deps<'a>, computer: &dyn Computer, tool: &str, args: &Value, id: &'a str) -> Answer {
    let number = |key: &str| args[key].as_f64();
    let text = |key: &str| args[key].as_str();
    let on = |key: &str| truthy(&args[key]);
    match tool {
        "browser_open" => match text("url").filter(|u| !u.is_empty()) {
            Some(url) => tools::open(deps, id, url).await,
            None => Err("browser_open: 'url' (string) is required".into()),
        },
        "browser_observe" => {
            let max = number("max").or_else(|| number("max_elements")).unwrap_or(200.0);
            tools::observe(deps, id, on("full"), max, on("screenshot")).await
        }
        "browser_act" => {
            let reference = number("ref").or_else(|| number("element_id"));
            tools::act(deps, id, Act { reference, action: text("action"), text: text("text"), value: text("value"), key: text("key"), dy: number("dy") }).await
        }
        "browser_extract" => tools::extract(deps, id, args.get("fields"), args.get("schema")).await,
        "browser_get_text" => tools::get_text(deps, id, number("ref"), number("max")).await,
        "browser_eval" => match text("expression").filter(|e| !e.trim().is_empty()) {
            Some(expression) => tools::eval(deps, id, expression).await,
            None => Err("browser_eval: 'expression' (non-empty string) is required".into()),
        },
        "browser_read_screen" => tools::read_screen(deps, id, text("question"), on("full_page")).await,
        "browser_console" => Ok(json!({ "error": "browser_console is available only for a visible native browser pane. Call open_browser_pane (with a url) first." })),
        "browser_network" => Ok(network(&deps.engine.network_entries(id), args)),
        "browser_save_state" => tools::save_state(deps, id, text("handle")).await,
        "browser_load_state" => tools::load_state(deps, id, text("handle"), external(args)).await,
        "browser_screenshot" => tools::screenshot(deps, id, on("full_page")).await,
        "browser_verify" => verify(deps, id, args).await,
        "browser_point" => match text("description").filter(|d| !d.trim().is_empty()) {
            Some(description) => tools::point(deps, id, description).await,
            None => Err("browser_point: 'description' (non-empty string) is required".into()),
        },
        "browser_import_chrome" => {
            let asked = Import::of(args);
            if asked.dry_run {
                return asked.dry_run(computer).await;
            }
            if asked.domains.is_empty() {
                return Err(NO_DOMAINS.into());
            }
            // The cookies go into the pane of the Mac: there is none here.
            Ok(json!({ "error": "browser_import_chrome requires the Topics native browser. Open the browser pane first (open_browser_pane / browser_open), then retry." }))
        }
        "browser_status" => status(deps, id).await,
        _ => Ok(json!({ "error": format!("Unknown browser tool: {tool}") })),
    }
}

/// `!!value`.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn external(args: &Value) -> bool {
    truthy(args.get("from_external").filter(|v| !v.is_null()).unwrap_or(&args["from_jarvis"]))
}

/// The label of the overlay while the call runs, in the language Bun writes it.
fn describe_action(tool: &str, args: &Value) -> String {
    let fixed = match tool {
        "browser_open" => {
            let host = args["url"].as_str().and_then(|u| url::Url::parse(u).ok()).and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();
            let host = host.strip_prefix("www.").unwrap_or(&host);
            return if host.is_empty() { "Naviga".into() } else { format!("Naviga su {host}") }; // allow-italian: the overlay of Bun
        }
        "browser_act" => match args["action"].as_str().unwrap_or_default() {
            "click" => "Clicca",
            "type" | "fill" => "Scrive",
            "scroll" => "Scorre la pagina", // allow-italian: the overlay of Bun
            "press" => match args["key"].as_str().filter(|k| !k.is_empty()) {
                Some(key) => return format!("Preme {key}"),
                None => "Preme un tasto", // allow-italian: the overlay of Bun
            },
            _ => "Interagisce",
        },
        "browser_observe" => "Osserva la pagina",                       // allow-italian: the overlay of Bun
        "browser_get_text" => "Legge il testo",                         // allow-italian: the overlay of Bun
        "browser_eval" => "Esegue uno script",                          // allow-italian: the overlay of Bun
        "browser_extract" => "Estrae dati",                             // allow-italian: the overlay of Bun
        "browser_read_screen" => "Legge lo schermo",                    // allow-italian: the overlay of Bun
        "browser_console" => "Legge la console",                        // allow-italian: the overlay of Bun
        "browser_network" => "Legge le richieste di rete",              // allow-italian: the overlay of Bun
        "browser_save_state" => "Salva la sessione",                    // allow-italian: the overlay of Bun
        "browser_load_state" => "Ripristina la sessione",               // allow-italian: the overlay of Bun
        "browser_screenshot" => "Cattura uno screenshot",               // allow-italian: the overlay of Bun
        "browser_verify" => "Verifica la pagina dopo la modifica",      // allow-italian: the overlay of Bun
        "browser_point" => "Individua un elemento",                     // allow-italian: the overlay of Bun
        "browser_import_chrome" => "Importa i login da Chrome",         // allow-italian: the overlay of Bun
        _ => "Al lavoro",                                               // allow-italian: the overlay of Bun
    };
    fixed.into()
}

/// The PNG of the pane as `(mime, base64)`, or the answer that says why not.
async fn pane_pixels(deps: &Deps<'_>, id: &str, missing: &str) -> Result<Result<(String, String), Value>, String> {
    let shot = deps.panes.delegate_op(id, "browser_screenshot", json!({})).await?;
    if shot.is_object() && shot.get("error").is_some() {
        return Ok(Err(shot));
    }
    Ok(match shot["data"].as_str().filter(|d| !d.is_empty()) {
        Some(data) => Ok((shot["mime"].as_str().unwrap_or("image/png").to_owned(), data.to_owned())),
        None => Err(json!({ "error": missing })),
    })
}

/// On disk, and its path in the answer: an agent cannot view a base64 blob.
async fn pane_screenshot(deps: &Deps<'_>, id: &str) -> Answer {
    let data = match pane_pixels(deps, id, "browser_screenshot: native pane returned no image data").await? {
        Ok((_, data)) => data,
        Err(why) => return Ok(why),
    };
    let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
    let path = tools::write_agent_screenshot(deps, &bytes, id, "png").map_err(|e| e.to_string())?;
    Ok(json!({ "format": "png", "path": path, "bytes": bytes.len() }))
}

async fn pane_vision(deps: &Deps<'_>, tool: &str, args: &Value, id: &str) -> Answer {
    let (_, image) = match pane_pixels(deps, id, "browser vision: native screenshot failed (no image data)").await? {
        Ok(pixels) => pixels,
        Err(why) => return Ok(why),
    };
    if tool == "browser_read_screen" {
        let question = args["question"].as_str();
        return Ok(tools::seen(deps.vision.describe_image(id, &image, question).await?, question));
    }
    let Some(description) = args["description"].as_str().filter(|d| !d.trim().is_empty()) else {
        return Ok(json!({ "error": "browser_point: 'description' (non-empty string) is required" }));
    };
    // The answer comes in the pixels of this size, whatever the density of the image.
    let size = deps.panes.delegate_op(id, "browser_eval", json!({ "expression": "JSON.stringify({width:innerWidth,height:innerHeight})" })).await?;
    let side = |v: &Value, key: &str| v[key].as_f64().is_some_and(|n| n > 0.0);
    let viewport = size["result"]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(|v| side(v, "width") && side(v, "height"))
        .unwrap_or_else(|| json!({ "width": 1280, "height": 800 }));
    let found = deps.vision.point_object(id, &image, description, &viewport).await?;
    if found.get("error").is_some() {
        return Ok(found);
    }
    let Some(target) = found["points"].get(0) else { return Ok(tools::no_candidates(description)) };
    // WKWebView has no trusted input: the element under the point is clicked in the page.
    let click = format!("(function(){{var el=document.elementFromPoint({},{});if(el){{el.click();return true}}return false}})()", target["x"], target["y"]);
    deps.panes.delegate_op(id, "browser_eval", json!({ "expression": click })).await?;
    Ok(json!({ "clicked": true, "point": target }))
}

const NO_DOMAINS: &str = "browser_import_chrome: \"domains\" (non-empty array) is required, e.g. [\"youtube.com\"]. Use dry_run:true to list importable hosts first.";

struct Import {
    domains: Vec<String>,
    profile: Option<String>,
    browser: Option<String>,
    dry_run: bool,
}

impl Import {
    fn of(args: &Value) -> Self {
        let text = |key: &str| args[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
        let domains = args["domains"].as_array().into_iter().flatten().map(|d| d.as_str().map_or_else(|| d.to_string(), str::to_owned)).collect();
        Self { domains, profile: text("profile"), browser: text("browser"), dry_run: truthy(&args["dry_run"]) }
    }

    async fn dry_run(self, computer: &dyn Computer) -> Answer {
        if self.browser.as_deref() == Some(ALL_BROWSERS) {
            let found = computer.cookie_browsers(self.domains, self.profile).await;
            let best = found.first().cloned().unwrap_or(Value::Null);
            return Ok(json!({ "dryRun": true, "browser": ALL_BROWSERS, "candidates": found, "best": best }));
        }
        computer.cookie_hosts(self.domains, self.profile.unwrap_or_else(|| "Default".into()), self.browser).await
    }
}

async fn import_into_the_pane(deps: &Deps<'_>, computer: &dyn Computer, args: &Value, id: &str) -> Answer {
    let mut asked = Import::of(args);
    if asked.dry_run {
        return asked.dry_run(computer).await;
    }
    if asked.browser.as_deref() == Some(ALL_BROWSERS) {
        let best = if asked.domains.is_empty() { None } else { computer.cookie_browsers(asked.domains.clone(), None).await.into_iter().next() };
        let Some(best) = best else { return Ok(json!({ "ok": true, "imported": 0, "note": "no browser has cookies for these domains" })) };
        asked.browser = best["browser"].as_str().map(str::to_owned);
        asked.profile = best["profile"].as_str().map(str::to_owned);
    }
    if asked.domains.is_empty() {
        return Err(NO_DOMAINS.into());
    }
    let read = computer.cookies(asked.domains, asked.profile.unwrap_or_else(|| "Default".into()), asked.browser).await?;
    let app_bound = &read["appBoundEncrypted"];
    if read["cookies"].as_array().is_none_or(Vec::is_empty) {
        return Ok(json!({ "ok": true, "imported": 0, "note": "no matching cookies (none found, all expired, or App-Bound encrypted)", "appBoundEncrypted": app_bound }));
    }
    let landed = deps.panes.delegate_op(id, "browser_import_chrome", json!({ "cookies": read["cookies"] })).await?;
    if landed.is_object() && landed.get("error").is_some() {
        return Ok(landed);
    }
    // What the pane really took, when it says so.
    let imported = if landed["imported"].is_number() { &landed["imported"] } else { &read["decrypted"] };
    let mut out = json!({ "ok": true, "browser": read["browser"], "profile": read["profile"], "imported": imported, "decryptFailed": read["decryptFailed"], "skippedEmpty": read["skippedEmpty"] });
    if truthy(app_bound) {
        out["appBoundEncrypted"] = app_bound.clone();
    }
    Ok(out)
}

/// The file as the page gets it: neither page can read the disk.
fn read_upload(computer: &dyn Computer, args: &Value) -> Result<Value, String> {
    let path = args["path"].as_str().map(str::trim).filter(|p| !p.is_empty()).ok_or("browser_upload: 'path' (string) is required")?;
    let missing = || format!("browser_upload: file not found: {path}");
    if !Path::new(path).is_file() {
        return Err(missing());
    }
    // SECURITY: judged on the real path, or a link inside an allowed folder would lead out of it.
    let real = std::fs::canonicalize(path).map_err(|_| missing())?;
    computer.check_upload(&real.to_string_lossy())?;
    let cannot = |e: std::io::Error| format!("browser_upload: cannot read {path}: {e}");
    let size = std::fs::metadata(&real).map_err(cannot)?.len();
    if size > UPLOAD_MAX_BYTES {
        return Err(format!("browser_upload: file too large ({size} bytes > {UPLOAD_MAX_BYTES})"));
    }
    let bytes = std::fs::read(&real).map_err(cannot)?;
    let name = |part: Option<&std::ffi::OsStr>| part.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let mut file = Map::new();
    if args["ref"].is_number() {
        file.insert("ref".into(), args["ref"].clone());
    }
    file.insert("dataB64".into(), STANDARD.encode(bytes).into());
    file.insert("filename".into(), name(Path::new(path).file_name()).into());
    file.insert("mime".into(), mime_of(&name(Path::new(path).extension()).to_lowercase()).into());
    Ok(Value::Object(file))
}

fn mime_of(extension: &str) -> &'static str {
    match extension {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "txt" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "zip" => "application/zip",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        _ => "application/octet-stream",
    }
}

/// `{result: "<json>"}` of a page script, parsed.
fn page_answer(read: &Value) -> Option<Value> {
    let result = &read["result"];
    let parsed = match result.as_str() {
        Some(text) => serde_json::from_str(text).ok()?,
        None => result.clone(),
    };
    (parsed.is_object() || parsed.is_array()).then_some(parsed)
}

async fn upload<'a>(deps: &'a Deps<'a>, id: &'a str, file: &Value) -> Answer {
    let _lock = Lock::take(deps, id);
    Ok(match deps.engine.eval_expression(id, &format!("({})({file})", UPLOAD_JS.trim())).await {
        Ok(read) => page_answer(&read).unwrap_or_else(|| json!({ "error": "browser_upload: unexpected result" })),
        Err(e) => json!({ "error": format!("browser_upload failed: {e}") }),
    })
}

async fn status<'a>(deps: &'a Deps<'a>, id: &'a str) -> Answer {
    let mut out = match deps.engine.eval_expression(id, STATUS_JS).await {
        Ok(read) => match page_answer(&read) {
            Some(out) => out,
            None => return Ok(json!({ "error": "browser_status: unexpected result" })),
        },
        Err(e) => return Ok(json!({ "error": format!("browser_status failed: {e}") })),
    };
    // Closed by itself, or the page would hang: here the agent learns there was one.
    if let Some(dialog) = deps.engine.last_dialog(id) {
        out["lastDialog"] = json!({ "type": dialog["type"], "message": dialog["message"], "handled": dialog["handled"] });
    }
    Ok(out)
}

/// `DATA_RESOURCE_TYPES`: what carries data, shown unless the caller names types.
const DATA_TYPES: [&str; 5] = ["xhr", "fetch", "document", "websocket", "eventsource"];

fn request_failed(entry: &Value) -> bool {
    truthy(&entry["failure"]) || entry["status"].as_i64().is_some_and(|s| s >= 400)
}

/// The latest requests that match, and how many there were in all.
fn network(all: &[Value], args: &Value) -> Value {
    let types: Vec<String> = args["types"].as_array().into_iter().flatten().filter_map(|t| t.as_str().map(str::to_lowercase)).collect();
    let needle = args["url_contains"].as_str().unwrap_or_default().to_lowercase();
    let only_failures = truthy(&args["only_failures"]);
    let shown: Vec<&Value> = all
        .iter()
        .filter(|e| {
            let kind = e["resourceType"].as_str().unwrap_or_default().to_lowercase();
            let kept = if types.is_empty() { DATA_TYPES.contains(&kind.as_str()) } else { types.contains(&kind) };
            kept && (!only_failures || request_failed(e)) && e["url"].as_str().unwrap_or_default().to_lowercase().contains(&needle)
        })
        .collect();
    let limit = args["limit"].as_f64().filter(|n| *n > 0.0).map_or(50, |n| n as usize);
    let shown = &shown[shown.len().saturating_sub(limit)..];
    json!({ "entries": shown, "shown": shown.len(), "recorded": all.len(), "failures": all.iter().filter(|e| request_failed(e)).count() })
}

fn check_checks(args: &Value) -> Result<Vec<Value>, String> {
    let given = |v: &Value| !v.is_null();
    if given(&args["url"]) && args["url"].as_str().is_none_or(|u| u.trim().is_empty()) {
        return Err("browser_verify: 'url' must be a non-empty absolute URL".into());
    }
    let checks = match args.get("checks") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(checks)) if checks.len() <= 30 => checks.clone(),
        Some(_) => return Err("browser_verify: 'checks' must contain at most 30 entries".into()),
    };
    for check in &checks {
        let Some(selector) = check["selector"].as_str().filter(|s| !s.trim().is_empty()) else {
            return Err("browser_verify: every check requires a non-empty selector".into());
        };
        let (text, visible, style) = (&check["text"], &check["visible"], &check["style"]);
        if !given(text) && !given(visible) && !given(style) {
            return Err(format!("browser_verify: check '{selector}' needs text, visible, or style"));
        }
        if given(text) && !text.is_string() {
            return Err(format!("browser_verify: text for '{selector}' must be a string"));
        }
        if given(visible) && !visible.is_boolean() {
            return Err(format!("browser_verify: visible for '{selector}' must be a boolean"));
        }
        if given(style) && style.as_object().is_none_or(|s| s.is_empty() || s.values().any(|v| !v.is_string())) {
            return Err(format!("browser_verify: style values for '{selector}' must be strings"));
        }
    }
    Ok(checks)
}

/// Reloads (or opens) the page and returns the evidence of a change: a picture,
/// the errors and failed requests of that load, each check with what it read.
async fn verify<'a>(deps: &'a Deps<'a>, id: &'a str, args: &Value) -> Answer {
    let checks = check_checks(args)?;
    let started = chrono::Utc::now().timestamp_millis();
    let _lock = Lock::take(deps, id);
    deps.caches.clear(id);
    if let Err(e) = load(deps, id, args["url"].as_str()).await {
        return Ok(json!({ "error": format!("browser_verify: page did not finish loading within 15 s: {e}") }));
    }
    Ok(evidence(deps, id, &checks, started).await.unwrap_or_else(|e| json!({ "error": format!("browser_verify failed: {e}") })))
}

/// Up to `load`: at `DOMContentLoaded` the stylesheets are still to come, and a
/// style check would read the old value.
async fn load(deps: &Deps<'_>, id: &str, url: Option<&str>) -> Result<(), String> {
    let deadline = Instant::now() + VERIFY_LOAD;
    match url {
        Some(url) => {
            let went = deps.engine.navigate(id, url).await?;
            if let Some(error) = went["error"].as_str().filter(|e| !e.is_empty()) {
                return Err(error.into());
            }
        }
        None => deps.engine.reload(id).await?,
    }
    let ready = Value::from("document.readyState === 'complete'");
    while Instant::now() < deadline {
        if deps.engine.evaluate(id, &ready).await? == true {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err("Timeout 15000ms exceeded.".into())
}

async fn evidence(deps: &Deps<'_>, id: &str, checks: &[Value], started: i64) -> Answer {
    let results = deps.engine.evaluate(id, &format!("({})({})", VERIFY_JS.trim(), Value::from(checks.to_vec())).into()).await?;
    let since = |entry: &&Value, key: &str| entry[key].as_i64().is_some_and(|at| at >= started);
    let console = deps.engine.console_messages(id);
    let errors: Vec<Value> = console
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| since(m, "timestamp") && m["level"] == "error")
        .map(|m| json!({ "level": m["level"], "text": m["text"] }))
        .collect();
    let requests = deps.engine.network_entries(id);
    let failures: Vec<&Value> = requests.iter().filter(|e| since(e, "startedAt") && request_failed(e)).collect();
    let bytes = deps.engine.screenshot(id, ShotOptions { format: Some("jpeg".into()), quality: Some(70.0), full_page: None }).await?;
    let viewport = deps.engine.viewport(id).await?;
    let path = tools::write_agent_screenshot(deps, &bytes, id, "jpg").map_err(|e| e.to_string())?;
    let page = deps.engine.evaluate(id, &"({url:location.href,title:document.title})".into()).await?;
    Ok(json!({
        "url": page["url"],
        "title": page["title"],
        "screenshot": { "format": "jpeg", "path": path, "bytes": bytes.len(), "viewport": viewport },
        "consoleErrors": errors,
        "failedRequests": failures,
        "checks": results,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_latest_data_requests_are_shown_and_the_rest_is_counted() {
        let entry = |url: &str, kind: &str, status: i64| json!({ "url": url, "resourceType": kind, "status": status });
        let all = [entry("https://a/app.js", "script", 200), entry("https://a/API/1", "fetch", 500), entry("https://a/api/2", "xhr", 200)];
        let read = network(&all, &json!({ "url_contains": "api" }));
        assert_eq!((&read["shown"], &read["recorded"], &read["failures"]), (&json!(2), &json!(3), &json!(1)));
        assert_eq!(network(&all, &json!({ "limit": 1 }))["entries"][0]["url"], "https://a/api/2");
        assert_eq!(network(&all, &json!({ "types": ["Script"] }))["shown"], 1);
        assert_eq!(network(&all, &json!({ "only_failures": true }))["shown"], 1);
    }

    #[test]
    fn a_check_without_a_question_is_refused() {
        assert!(check_checks(&json!({ "checks": [{ "selector": "h1" }] })).unwrap_err().contains("needs text, visible, or style"));
        assert!(check_checks(&json!({ "checks": [{ "selector": "h1", "style": {} }] })).unwrap_err().contains("must be strings"));
        assert!(check_checks(&json!({ "url": " " })).is_err());
        assert_eq!(check_checks(&json!({ "checks": [{ "selector": "h1", "text": "x" }] })).unwrap().len(), 1);
    }

    #[test]
    fn the_overlay_says_what_the_agent_does() {
        assert_eq!(describe_action("browser_open", &json!({ "url": "https://www.example.com/x" })), "Naviga su example.com"); // allow-italian: the overlay of Bun
        assert_eq!(describe_action("browser_act", &json!({ "action": "press", "key": "Enter" })), "Preme Enter");
    }
}
