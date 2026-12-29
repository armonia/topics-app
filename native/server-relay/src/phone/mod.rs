//! `server/phone-sim/phone-sim.ts`: "try it on a phone" for agents. One entry
//! point, a backend picked by the system and always named in the outcome.
//!
//! Calls block (they run external tools): from async code, use
//! `spawn_blocking`.

pub mod bplist;
pub mod inspector;
mod real;

use std::io;
use std::path::PathBuf;

use serde_json::{json, Value};

pub use inspector::{CaptureOptions, ConsoleCapture};
pub use real::RealPhoneEnv;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backend {
    IosSimulator,
    AndroidEmulator,
    WebkitPlaywright,
    Cloud,
}

impl Backend {
    pub fn as_str(self) -> &'static str {
        match self {
            Backend::IosSimulator => "ios-simulator",
            Backend::AndroidEmulator => "android-emulator",
            Backend::WebkitPlaywright => "webkit-playwright",
            Backend::Cloud => "cloud",
        }
    }

    /// `BACKEND_NOTES`.
    pub fn note(self) -> String {
        const LIMIT: &str = "Limit: this backend does not measure fps, heat or memory of a real iPhone. Use it for crashes, correctness and WebKit/Safari behaviour.";
        match self {
            Backend::IosSimulator => format!("Backend ios-simulator: real iOS Safari engine on the simulator. JavaScriptCore memory limits (Gigacage) are NOT verified to match a phone. {LIMIT}"),
            Backend::AndroidEmulator => format!("Backend android-emulator: Chrome on Android, not Safari. {LIMIT}"),
            Backend::WebkitPlaywright => format!("Backend webkit-playwright: WebKit with an iPhone profile (viewport, user agent, touch). It is NOT Safari on iOS (different memory configuration and iOS-only features). {LIMIT}"),
            Backend::Cloud => "Backend cloud: real devices, the only one that measures fps and heat. Paid, needs an account.".to_owned(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Open,
    Screenshot,
    RecordStart,
    RecordStop,
    Console,
    Close,
    Status,
}

impl Action {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "open" => Action::Open,
            "screenshot" => Action::Screenshot,
            "record_start" => Action::RecordStart,
            "record_stop" => Action::RecordStop,
            "console" => Action::Console,
            "close" => Action::Close,
            "status" => Action::Status,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Default)]
pub struct RunResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, Default)]
pub struct RunOptions {
    pub timeout_ms: Option<u64>,
    pub stdout_file: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Interrupt,
    Terminate,
}

/// Everything the tool touches outside itself (`PhoneEnv`).
pub trait PhoneEnv {
    /// As `process.platform`: `darwin`, `linux`, `win32`.
    fn platform(&self) -> String;
    fn run(&self, cmd: &[String], options: RunOptions) -> io::Result<RunResult>;
    /// Spawns a long lived process (video recording) and returns its pid.
    fn spawn(&self, cmd: &[String], max_seconds: f64) -> io::Result<u32>;
    fn signal(&self, pid: u32, signal: Signal);
    /// Where screenshots and videos are written.
    fn media_dir(&self) -> PathBuf;
    /// State files (recording pid).
    fn state_dir(&self) -> PathBuf;
    fn has_playwright_webkit(&self) -> bool;
    fn playwright_module(&self) -> Option<String>;
    /// `None`: no Web Inspector here, the system log only.
    fn inspect_console(&self, udid: &str, options: &CaptureOptions) -> Option<Result<ConsoleCapture, String>>;
    fn sleep(&self, seconds: f64);
    /// 1-minute load divided by the cores, `None` when not measured.
    fn load_per_core(&self) -> Option<f64>;
    fn now(&self) -> u64;
}

#[derive(Debug, Clone, Default)]
pub struct Params {
    pub action: Option<Action>,
    pub url: Option<String>,
    pub device: Option<String>,
    pub backend: Option<String>,
    pub seconds: Option<f64>,
}

pub const DEVICE_NAME: &str = "topics-phone-iphone";
pub const MAX_RECORD_SECONDS: f64 = 120.0;
const MAX_SESSION_SECONDS: u64 = 1800;
/// The load over which self-started turns wait (`turn_ceiling_defaults`).
const BUSY_LOAD_PER_CORE: f64 = 1.5;
/// How long a simulator asked by name waits for the load to drop.
const MAX_LOAD_WAIT_SECONDS: u64 = 120;
const LOAD_POLL_SECONDS: u64 = 5;

type Failure = String;

struct Done {
    text: String,
    media: Option<String>,
}

fn said(text: impl Into<String>) -> Result<Done, Failure> {
    Ok(Done { text: text.into(), media: None })
}

fn run<E: PhoneEnv + ?Sized>(env: &E, cmd: &[&str]) -> Result<RunResult, Failure> {
    run_with(env, cmd, RunOptions::default())
}

fn run_with<E: PhoneEnv + ?Sized>(env: &E, cmd: &[&str], options: RunOptions) -> Result<RunResult, Failure> {
    let cmd: Vec<String> = cmd.iter().map(|s| (*s).to_owned()).collect();
    env.run(&cmd, options).map_err(|e| e.to_string())
}

fn timeout(ms: u64) -> RunOptions {
    RunOptions { timeout_ms: Some(ms), stdout_file: None }
}

fn spawn<E: PhoneEnv + ?Sized>(env: &E, cmd: &[&str], max_seconds: f64) -> Result<u32, Failure> {
    let cmd: Vec<String> = cmd.iter().map(|s| (*s).to_owned()).collect();
    env.spawn(&cmd, max_seconds).map_err(|e| e.to_string())
}

fn write(path: PathBuf, content: impl AsRef<[u8]>) -> Result<(), Failure> {
    std::fs::write(path, content).map_err(|e| e.to_string())
}

fn read(path: &PathBuf) -> Result<String, Failure> {
    std::fs::read(path).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(|e| e.to_string())
}

fn json_of(text: &str) -> Result<Value, Failure> {
    crate::js::parse(text).ok_or_else(|| "JSON Parse error".to_owned())
}

fn path_string(p: PathBuf) -> String {
    p.to_string_lossy().into_owned()
}

/// Lines as a JavaScript `m` flag sees them.
fn lines(s: &str) -> impl Iterator<Item = &str> {
    s.split(['\n', '\r', '\u{2028}', '\u{2029}'])
}

fn webkit_missing() -> String {
    "No phone backend available: Playwright WebKit is not installed here. Install it once with `bunx playwright install webkit`, or use backend cloud.".to_owned()
}

/// Picks the backend: an explicit choice wins, else the best one here.
pub fn pick_backend<E: PhoneEnv + ?Sized>(
    env: &E,
    wanted: Option<&str>,
    device: Option<&str>,
) -> Result<Backend, String> {
    let webkit = || {
        if env.has_playwright_webkit() {
            Ok(Backend::WebkitPlaywright)
        } else {
            Err(webkit_missing())
        }
    };
    if wanted == Some("cloud") {
        return Ok(Backend::Cloud);
    }
    if device == Some("android") || wanted == Some("android-emulator") {
        let live = run(env, &["adb", "devices"])
            .is_ok_and(|d| d.code == 0 && lines(&d.stdout).any(|l| l.ends_with("\tdevice")));
        return if live {
            Ok(Backend::AndroidEmulator)
        } else {
            Err("No Android emulator or device is running (adb devices is empty). Start one from the Android SDK, then retry.".to_owned())
        };
    }
    if wanted == Some("webkit-playwright") {
        return webkit();
    }
    if env.platform() == "darwin" {
        let runtimes = run(env, &["xcrun", "simctl", "list", "runtimes", "available"]);
        if runtimes.is_ok_and(|r| r.code == 0 && r.stdout.contains("iOS")) {
            return Ok(Backend::IosSimulator);
        }
        if wanted == Some("ios-simulator") {
            return Err("Xcode iOS Simulator is not available (xcrun simctl lists no iOS runtime).".to_owned());
        }
    } else if wanted == Some("ios-simulator") {
        return Err(
            "The iOS Simulator exists only on macOS. Use webkit-playwright (not real Safari) or cloud.".to_owned()
        );
    }
    webkit()
}

// ── iOS Simulator ───────────────────────────────────────────────────────────

/// `(udid, state)` of our simulator.
fn find_device<E: PhoneEnv + ?Sized>(env: &E) -> Result<Option<(String, String)>, Failure> {
    let r = run(env, &["xcrun", "simctl", "list", "devices", "-j"])?;
    if r.code != 0 {
        return Ok(None);
    }
    let all = json_of(&r.stdout)?;
    let runtimes = all["devices"].as_object().ok_or("simctl listed no devices object")?;
    let text = |d: &Value, k: &str| d[k].as_str().unwrap_or_default().to_owned();
    Ok(runtimes
        .values()
        .filter_map(Value::as_array)
        .flatten()
        .find(|d| d["name"] == DEVICE_NAME)
        .map(|d| (text(d, "udid"), text(d, "state"))))
}

/// `^iPhone \d+$`.
fn numbered_iphone(name: &str) -> bool {
    name.strip_prefix("iPhone ").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

fn ensure_booted<E: PhoneEnv + ?Sized>(env: &E) -> Result<String, Failure> {
    let (udid, state) = match find_device(env)? {
        Some(found) => found,
        None => {
            let listed = run(env, &["xcrun", "simctl", "list", "runtimes", "available", "-j"])?;
            let listed = json_of(&listed.stdout)?;
            let runtimes = listed["runtimes"].as_array().ok_or("simctl listed no runtimes")?;
            let name = |v: &Value| v["name"].as_str().unwrap_or_default().to_owned();
            let runtime = runtimes.iter().rfind(|r| name(r).starts_with("iOS"));
            // Only a device type the runtime supports.
            let types: Vec<&Value> = runtime
                .and_then(|r| r["supportedDeviceTypes"].as_array())
                .map(|t| t.iter().collect())
                .unwrap_or_default();
            let chosen = types
                .iter()
                .find(|t| numbered_iphone(&name(t)))
                .or_else(|| types.iter().find(|t| name(t).contains("iPhone")));
            let (Some(chosen), Some(runtime)) = (chosen, runtime) else {
                return Err("no iPhone device type or iOS runtime installed".into());
            };
            let id = |v: &Value| v["identifier"].as_str().unwrap_or_default().to_owned();
            let created = run(env, &["xcrun", "simctl", "create", DEVICE_NAME, &id(chosen), &id(runtime)])?;
            if created.code != 0 {
                return Err(format!("simctl create failed: {}", crate::js::trim(&created.stderr)));
            }
            (crate::js::trim(&created.stdout).to_owned(), "Shutdown".to_owned())
        }
    };
    if state != "Booted" {
        let booted = run_with(env, &["xcrun", "simctl", "boot", &udid], timeout(120_000))?;
        if booted.code != 0 && !booted.stderr.contains("current state: Booted") {
            return Err(format!("simctl boot failed: {}", crate::js::trim(&booted.stderr)));
        }
        run_with(env, &["xcrun", "simctl", "bootstatus", &udid], timeout(180_000))?;
    }
    Ok(udid)
}

/// Booting the simulator took a loaded Mac from 100 to 487 of load. So on a
/// busy machine `auto` answers with WebKit, and a simulator asked by name (or
/// with no WebKit to fall back on) waits for room, up to a cap. Gives the
/// backend to use and what to say first.
fn make_room<E: PhoneEnv + ?Sized>(
    env: &E,
    action: Action,
    wanted: Option<&str>,
) -> Result<Result<(Backend, String), String>, Failure> {
    let go = || Ok(Ok((Backend::IosSimulator, String::new())));
    let busy = || env.load_per_core().unwrap_or(0.0) > BUSY_LOAD_PER_CORE;
    let boots = matches!(action, Action::Open | Action::Screenshot | Action::Console | Action::RecordStart);
    if !boots || !busy() || find_device(env)?.is_some_and(|(_, state)| state == "Booted") {
        return go();
    }
    let load = || format!("load {:.1} per core, limit {BUSY_LOAD_PER_CORE}", env.load_per_core().unwrap_or(0.0));
    if wanted.is_none_or(|w| w.is_empty() || w == "auto") && env.has_playwright_webkit() {
        let note = format!("The Mac is busy ({}): the iOS Simulator was not started, WebKit was used instead. Ask backend ios-simulator to wait for it.\n", load());
        return Ok(Ok((Backend::WebkitPlaywright, note)));
    }
    for _ in 0..MAX_LOAD_WAIT_SECONDS / LOAD_POLL_SECONDS {
        env.sleep(LOAD_POLL_SECONDS as f64);
        if !busy() {
            return go();
        }
    }
    Ok(Err(format!("the Mac is still busy after {MAX_LOAD_WAIT_SECONDS}s ({}), so the iOS Simulator was not started. Retry later, or use backend webkit-playwright.", load())))
}

fn timer_file<E: PhoneEnv + ?Sized>(env: &E) -> PathBuf {
    env.state_dir().join("phone-session-timer.json")
}

fn pid_of(v: &Value) -> Option<u32> {
    v["pid"].as_u64().and_then(|p| u32::try_from(p).ok())
}

fn cancel_session_timer<E: PhoneEnv + ?Sized>(env: &E) {
    let file = timer_file(env);
    if !file.exists() {
        return;
    }
    if let Some(pid) = read(&file).ok().and_then(|t| json_of(&t).ok()).as_ref().and_then(pid_of) {
        env.signal(pid, Signal::Terminate);
    }
    let _ = std::fs::remove_file(file);
}

fn recording_file<E: PhoneEnv + ?Sized>(env: &E, backend: &str) -> PathBuf {
    env.state_dir().join(format!("phone-rec-{backend}.json"))
}

fn console_file<E: PhoneEnv + ?Sized>(env: &E) -> PathBuf {
    env.state_dir().join("phone-ios-console.txt")
}

fn format_lines(c: &ConsoleCapture) -> String {
    if c.lines.is_empty() {
        "(the page logged nothing)".to_owned()
    } else {
        c.lines.join("\n")
    }
}

/// Console of a fresh open: reloads once under the inspector and keeps the
/// lines for later `console` calls.
fn open_console<E: PhoneEnv + ?Sized>(env: &E, udid: &str, url: &str, wait: f64) -> String {
    let _ = std::fs::remove_file(console_file(env));
    let options = CaptureOptions { url: Some(url.to_owned()), seconds: wait, reload: true };
    let failed = |why: String| {
        env.sleep(wait);
        format!("Console: Web Inspector unavailable ({why}), call console for the system log.")
    };
    match env.inspect_console(udid, &options) {
        None => {
            env.sleep(wait);
            "Console: Web Inspector not available here, call console for the system log.".to_owned()
        }
        Some(Err(why)) => failed(why),
        Some(Ok(c)) => {
            let page = if c.page.is_empty() { url } else { &c.page };
            let text = format!(
                "Console of {page} from the Web Inspector (the page was reloaded once to capture the load, so scripts ran twice):\n{}",
                format_lines(&c)
            );
            match write(console_file(env), &text) {
                Ok(()) => text,
                Err(why) => failed(why),
            }
        }
    }
}

/// Lines saved by the last open plus a live listen; the system log if the
/// inspector fails.
fn live_console<E: PhoneEnv + ?Sized>(env: &E, udid: &str, seconds: Option<f64>) -> Result<String, Failure> {
    let file = console_file(env);
    let saved = if file.exists() { format!("{}\n\n", read(&file)?) } else { String::new() };
    let options = CaptureOptions { url: None, seconds: seconds.unwrap_or(3.0).min(30.0), reload: false };
    let why = match env.inspect_console(udid, &options) {
        Some(Ok(c)) => {
            return Ok(format!(
                "{saved}Live console of {} (what the page has logged and what it logs in the next seconds):\n{}",
                c.page,
                format_lines(&c)
            ));
        }
        Some(Err(why)) => why,
        None => "Web Inspector not available here".to_owned(),
    };
    let predicate = "process == \"MobileSafari\" OR process == \"com.apple.WebKit.WebContent\"";
    let r = run_with(
        env,
        &[
            "xcrun",
            "simctl",
            "spawn",
            udid,
            "log",
            "show",
            "--last",
            "2m",
            "--style",
            "compact",
            "--predicate",
            predicate,
        ],
        timeout(60_000),
    )?;
    let all: Vec<&str> = r.stdout.split('\n').collect();
    let tail = all[all.len().saturating_sub(60)..].join("\n");
    Ok(format!("{saved}System log of Safari/WebContent, last 2 minutes (Web Inspector failed: {why}, so page console.log may be missing):\n{tail}"))
}

fn stop_recording<E: PhoneEnv + ?Sized>(env: &E, backend: &str) -> Result<Done, Failure> {
    let f = recording_file(env, backend);
    if !f.exists() {
        return said("No recording in progress.");
    }
    let state = json_of(&read(&f)?)?;
    if let Some(pid) = pid_of(&state) {
        env.signal(pid, Signal::Interrupt);
    }
    let _ = std::fs::remove_file(f);
    env.sleep(2.0);
    Ok(Done { text: "Recording stopped.".into(), media: state["file"].as_str().map(str::to_owned) })
}

fn ios_action<E: PhoneEnv + ?Sized>(
    env: &E,
    action: Action,
    url: Option<&str>,
    seconds: Option<f64>,
) -> Result<Done, Failure> {
    if action == Action::Status {
        return said(match find_device(env)? {
            Some((_, state)) => format!("Simulator {DEVICE_NAME}: {state}"),
            None => "No simulator created yet (the first open creates and boots it).".to_owned(),
        });
    }
    if action == Action::Close {
        let device = find_device(env)?;
        cancel_session_timer(env);
        if let Some((udid, _)) = device {
            run(env, &["xcrun", "simctl", "shutdown", &udid])?;
        }
        return said("Simulator shut down.");
    }
    // Stopping a recording needs no device: never boot one for it.
    if action == Action::RecordStop {
        return stop_recording(env, "ios");
    }
    let udid = ensure_booted(env)?;
    let shot = || -> Result<String, Failure> {
        let file = path_string(env.media_dir().join(format!("phone-ios-{}.png", env.now())));
        let r = run(env, &["xcrun", "simctl", "io", &udid, "screenshot", &file])?;
        if r.code != 0 {
            return Err(format!("screenshot failed: {}", crate::js::trim(&r.stderr)));
        }
        Ok(file)
    };
    match action {
        Action::Open => {
            let url = url.ok_or("open needs a url")?;
            let r = run(env, &["xcrun", "simctl", "openurl", &udid, url])?;
            if r.code != 0 {
                return Err(format!("openurl failed: {}", crate::js::trim(&r.stderr)));
            }
            // The inspector listens during the wait, so it is not extra time.
            let note = open_console(env, &udid, url, seconds.unwrap_or(6.0).min(30.0));
            let media = shot()?;
            // The booted simulator heats the machine: it shuts itself down. A
            // newer open replaces the previous timer.
            cancel_session_timer(env);
            let script = format!("sleep {MAX_SESSION_SECONDS} && xcrun simctl shutdown {udid}");
            let pid = spawn(env, &["sh", "-c", &script], (MAX_SESSION_SECONDS + 30) as f64)?;
            write(timer_file(env), json!({ "pid": pid }).to_string())?;
            let minutes = MAX_SESSION_SECONDS / 60;
            Ok(Done {
                text: format!("Opened {url} in Safari on the iOS Simulator. The simulator shuts itself down at most {minutes} minutes after an open (call close earlier to free it).\n{note}"),
                media: Some(media),
            })
        }
        Action::Screenshot => Ok(Done { text: "Screenshot taken.".into(), media: Some(shot()?) }),
        Action::Console => said(live_console(env, &udid, seconds)?),
        Action::RecordStart => {
            let file = path_string(env.media_dir().join(format!("phone-ios-{}.mp4", env.now())));
            let cap = seconds.unwrap_or(MAX_RECORD_SECONDS).min(MAX_RECORD_SECONDS);
            let cmd = ["xcrun", "simctl", "io", &udid, "recordVideo", "--codec=h264", "--force", &file];
            let pid = spawn(env, &cmd, cap)?;
            write(recording_file(env, "ios"), json!({"pid": pid, "file": file}).to_string())?;
            said(format!("Recording started (stops by itself after {cap}s, cap {MAX_RECORD_SECONDS}s: a heavy game heats the machine)."))
        }
        Action::Status | Action::Close | Action::RecordStop => Err("unknown action".into()),
    }
}

// ── Android ─────────────────────────────────────────────────────────────────

fn android_action<E: PhoneEnv + ?Sized>(env: &E, action: Action, url: Option<&str>) -> Result<Done, Failure> {
    // One pinned device: an emulator is preferred over a plugged in phone.
    let listed = run(env, &["adb", "devices"])?;
    let serials: Vec<&str> = lines(&listed.stdout)
        .filter_map(|l| l.strip_suffix("\tdevice"))
        .filter(|s| !s.is_empty() && !s.contains(crate::js::is_space))
        .collect();
    let serial = *serials
        .iter()
        .find(|s| s.starts_with("emulator-"))
        .or_else(|| serials.first())
        .ok_or("No Android emulator or device is running.")?;
    let adb = |args: &[&'_ str]| -> Vec<String> {
        ["adb", "-s", serial].iter().chain(args).map(|s| (*s).to_owned()).collect()
    };
    let exec = |args: &[&str], options: RunOptions| env.run(&adb(args), options).map_err(|e| e.to_string());
    let shot = || -> Result<String, Failure> {
        let file = env.media_dir().join(format!("phone-android-{}.png", env.now()));
        let options = RunOptions { timeout_ms: None, stdout_file: Some(file.clone()) };
        let r = exec(&["exec-out", "screencap", "-p"], options)?;
        if r.code != 0 {
            return Err(format!("screencap failed: {}", crate::js::trim(&r.stderr)));
        }
        Ok(path_string(file))
    };
    match action {
        Action::Open => {
            let url = url.ok_or("open needs a url")?;
            exec(&["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url], RunOptions::default())?;
            env.sleep(3.0);
            Ok(Done { text: format!("Opened {url} on the Android device."), media: Some(shot()?) })
        }
        Action::Screenshot => Ok(Done { text: "Screenshot taken.".into(), media: Some(shot()?) }),
        Action::Console => {
            let r = exec(&["logcat", "-d", "-t", "80", "chromium:V", "*:S"], RunOptions::default())?;
            said(format!("Chromium log, last lines:\n{}", r.stdout))
        }
        Action::Close => {
            exec(&["shell", "input", "keyevent", "KEYCODE_HOME"], RunOptions::default())?;
            said("Browser sent to background (the device was not started by this tool, so it is left running).")
        }
        Action::Status => said("Android device reachable."),
        Action::RecordStart => {
            let limit = MAX_RECORD_SECONDS.to_string();
            let cmd = adb(&["shell", "screenrecord", "--time-limit", &limit, "/sdcard/topics-rec.mp4"]);
            let pid = env.spawn(&cmd, MAX_RECORD_SECONDS).map_err(|e| e.to_string())?;
            write(recording_file(env, "android"), json!({"pid": pid, "file": ""}).to_string())?;
            said(format!("Recording started (cap {MAX_RECORD_SECONDS}s)."))
        }
        Action::RecordStop => {
            let file = env.media_dir().join(format!("phone-android-{}.mp4", env.now()));
            let stopped = stop_recording(env, "android")?;
            let file = path_string(file);
            exec(&["pull", "/sdcard/topics-rec.mp4", &file], RunOptions::default())?;
            Ok(Done { text: stopped.text, media: Some(file) })
        }
    }
}

// ── WebKit (Playwright) ─────────────────────────────────────────────────────

/// One shot script: load with an iPhone profile, capture console and picture.
pub fn webkit_script(url: &str, out: &str, wait_ms: f64, playwright: &str) -> String {
    let quote = |s: &str| Value::from(s).to_string();
    format!(
        r#"const {{ webkit, devices }} = require({playwright});
(async () => {{
  const b = await webkit.launch();
  const c = await b.newContext({{ ...devices["iPhone 15"] }});
  const p = await c.newPage();
  const logs = [];
  p.on("console", (m) => logs.push("[" + m.type() + "] " + m.text()));
  p.on("pageerror", (e) => logs.push("[pageerror] " + e.message));
  await p.goto({url}, {{ waitUntil: "load", timeout: 30000 }});
  await p.waitForTimeout({wait_ms});
  await p.screenshot({{ path: {out} }});
  console.log(JSON.stringify(logs));
  await b.close();
}})().catch((e) => {{ console.error(e.message); process.exit(1); }});
"#,
        playwright = quote(playwright),
        url = quote(url),
        out = quote(out),
    )
}

fn webkit_action<E: PhoneEnv + ?Sized>(
    env: &E,
    action: Action,
    url: Option<&str>,
    seconds: Option<f64>,
) -> Result<Done, Failure> {
    match action {
        Action::Status => {
            return said("Playwright WebKit available. Sessions are one-shot: each open loads the page afresh.")
        }
        Action::Close => return said("Nothing to close: webkit-playwright sessions end by themselves."),
        Action::RecordStart | Action::RecordStop => {
            return said(
                "Video is not available on webkit-playwright; use screenshots, or the ios-simulator backend on macOS.",
            )
        }
        Action::Screenshot | Action::Console => {
            return said(
                "This backend is one-shot: call open (it returns the screenshot and the console of that load).",
            )
        }
        Action::Open => {}
    }
    let url = url.ok_or("open needs a url")?;
    let playwright = env.playwright_module().ok_or_else(webkit_missing)?;
    let out = path_string(env.media_dir().join(format!("phone-webkit-{}.png", env.now())));
    let script = std::env::temp_dir().join(format!("phone-webkit-{}.cjs", env.now()));
    write(script.clone(), webkit_script(url, &out, seconds.unwrap_or(3.0).min(30.0) * 1000.0, &playwright))?;
    let r = run_with(env, &["node", &path_string(script.clone())], timeout(90_000))?;
    let _ = std::fs::remove_file(script);
    if r.code != 0 {
        return Err(format!("webkit run failed: {}", crate::js::trim(&r.stderr)));
    }
    let last = crate::js::trim(&r.stdout).split('\n').next_back().filter(|l| !l.is_empty()).unwrap_or("[]");
    let logs = json_of(last)?;
    let logs: Vec<String> = logs
        .as_array()
        .ok_or("the WebKit run printed no log list")?
        .iter()
        .map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_owned))
        .collect();
    Ok(Done {
        text: format!("Loaded {url} in WebKit (iPhone profile).\nConsole ({}):\n{}", logs.len(), logs.join("\n")),
        media: Some(out),
    })
}

// ── Entry point ─────────────────────────────────────────────────────────────

/// `phoneTest`: the text given back to the agent. `Err` only when the media or
/// state directories cannot be created or the action is missing.
pub fn phone_test<E: PhoneEnv + ?Sized>(env: &E, p: &Params) -> io::Result<String> {
    let action = p.action.ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing action"))?;
    std::fs::create_dir_all(env.media_dir())?;
    std::fs::create_dir_all(env.state_dir())?;
    let picked = match pick_backend(env, p.backend.as_deref(), p.device.as_deref()) {
        Ok(picked) => picked,
        Err(why) => return Ok(format!("phone_test: {why}")),
    };
    let url = p.url.as_deref().filter(|u| !u.is_empty());
    let (picked, first) = if picked == Backend::IosSimulator {
        match make_room(env, action, p.backend.as_deref()) {
            Ok(Ok(room)) => room,
            Ok(Err(why)) => return Ok(format!("phone_test: {why}")),
            Err(why) => return Ok(format!("phone_test ({}) failed: {why}", picked.as_str())),
        }
    } else {
        (picked, String::new())
    };
    let done = match picked {
        Backend::Cloud => {
            return Ok(format!(
                "phone_test: {} No cloud provider is configured in this install, so nothing was run.",
                picked.note()
            ))
        }
        Backend::IosSimulator => ios_action(env, action, url, p.seconds),
        Backend::AndroidEmulator => android_action(env, action, url),
        Backend::WebkitPlaywright => webkit_action(env, action, url, p.seconds),
    };
    let finish = |r: Done| -> Result<String, Failure> {
        let page_file = env.state_dir().join("phone-last-url.txt");
        let opening = action == Action::Open;
        if let (true, Some(url)) = (opening, url) {
            write(page_file.clone(), url)?;
        }
        // The page the picture shows rides in the result.
        let page = if opening {
            url.map(str::to_owned)
        } else if page_file.exists() {
            Some(read(&page_file)?)
        } else {
            None
        };
        let media = match r.media.filter(|m| !m.is_empty()) {
            Some(m) => {
                let page = page.filter(|p| !p.is_empty()).map_or(String::new(), |p| format!("\nPage: {p}"));
                format!("{page}\n[media: {m}]")
            }
            None => String::new(),
        };
        Ok(format!("{first}{}\n{}{media}", r.text, picked.note()))
    };
    Ok(done.and_then(finish).unwrap_or_else(|why| format!("phone_test ({}) failed: {why}", picked.as_str())))
}
