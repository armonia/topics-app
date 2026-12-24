//! `server/phone-sim/ios-inspector.ts`: the page console of Safari in the iOS
//! Simulator, read from the Web Inspector. Binary plists over a unix socket,
//! then the WebKit inspector protocol wrapped in `Target` messages.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsoleCapture {
    /// The page the lines come from, as the inspector reports it.
    pub page: String,
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct CaptureOptions {
    pub url: Option<String>,
    pub seconds: f64,
    /// Reload once after attaching: the inspector does not replay earlier lines.
    pub reload: bool,
}

/// The webinspectord socket of one simulator. `run` gives `(exit code, stdout)`.
pub fn find_inspector_socket(
    mut run: impl FnMut(&[&str]) -> std::io::Result<(i32, String)>,
    udid: &str,
) -> std::io::Result<Option<String>> {
    let (code, listing) = run(&["lsof", "-aUc", "launchd_sim", "-Fpn"])?;
    if code != 0 {
        return Ok(None);
    }
    let mut pid = String::new();
    for line in listing.split('\n') {
        if let Some(rest) = line.strip_prefix('p') {
            pid = rest.to_owned();
        } else if let Some(path) = line.strip_prefix('n') {
            if line.ends_with("com.apple.webinspectord_sim.socket") && !pid.is_empty() {
                let (_, command) = run(&["ps", "-o", "command=", "-p", &pid])?;
                if command.contains(udid) {
                    return Ok(Some(path.to_owned()));
                }
            }
        }
    }
    Ok(None)
}

#[cfg(not(unix))]
pub fn capture_console(_socket_path: &str, _options: &CaptureOptions) -> Result<ConsoleCapture, String> {
    Err("the Web Inspector socket exists only on unix systems".into())
}

#[cfg(unix)]
pub use unix::capture_console;

#[cfg(unix)]
mod unix {
    use std::io::{ErrorKind, Read, Write};
    use std::os::unix::net::UnixStream;
    use std::time::{Duration, Instant};

    use ring::rand::{SecureRandom, SystemRandom};
    use serde_json::{json, Value};

    use super::{CaptureOptions, ConsoleCapture};
    use crate::phone::bplist::{self, Plist};

    const ATTACH_WAIT: Duration = Duration::from_secs(8);
    const REDIRECT_GRACE: Duration = Duration::from_millis(2_500);
    /// Largest inspector message kept in memory.
    const MAX_MESSAGE: usize = 32 * 1024 * 1024;

    fn uuid() -> String {
        let mut b = [0u8; 16];
        let _ = SystemRandom::new().fill(&mut b);
        b[6] = b[6] & 0x0f | 0x40;
        b[8] = b[8] & 0x3f | 0x80;
        let hex: String = b.iter().map(|x| format!("{x:02X}")).collect();
        format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
    }

    fn string(s: &str) -> Plist {
        Plist::String(s.to_owned())
    }

    /// Pages of an application: id and url, in the order JavaScript lists keys.
    type Listing = Vec<(String, String)>;

    struct Session {
        socket: UnixStream,
        options: CaptureOptions,
        connection: String,
        sender: String,
        app: String,
        page: f64,
        page_url: String,
        sequence: u64,
        reloaded: bool,
        lines: Vec<String>,
        attach_at: Option<Instant>,
        end_at: Option<Instant>,
        grace: Option<(Instant, Listing, String)>,
        grace_used: bool,
    }

    impl Session {
        fn send(&mut self, selector: &str, argument: Vec<(&str, Plist)>) -> Result<(), String> {
            let argument = argument.into_iter().map(|(k, v)| (k.to_owned(), v)).collect();
            let message = Plist::Dict(vec![
                ("__selector".into(), string(selector)),
                ("__argument".into(), Plist::Dict(argument)),
            ]);
            let body = bplist::encode(&message).map_err(|e| e.0)?;
            let mut out = u32::try_from(body.len()).map_err(|e| e.to_string())?.to_be_bytes().to_vec();
            out.extend(body);
            // A write after the peer left is noticed by the timers, as in Bun.
            let _ = self.socket.write_all(&out);
            Ok(())
        }

        fn route(&self) -> Vec<(&'static str, Plist)> {
            vec![("WIRConnectionIdentifierKey", string(&self.connection)), ("WIRSenderKey", string(&self.sender))]
        }

        fn ask_page(&mut self, target: &str, method: &str) -> Result<(), String> {
            self.sequence += 1;
            let inner = json!({"id": self.sequence, "method": method}).to_string();
            self.sequence += 1;
            let outer = json!({"id": self.sequence, "method": "Target.sendMessageToTarget",
                "params": {"targetId": target, "message": inner}});
            let mut argument = self.route();
            argument.push(("WIRApplicationIdentifierKey", string(&self.app)));
            argument.push(("WIRPageIdentifierKey", Plist::Number(self.page)));
            argument.push(("WIRSocketDataKey", Plist::Data(outer.to_string().into_bytes())));
            self.send("_rpc_forwardSocketData:", argument)
        }

        fn attach(&mut self, id: &str, listing: &Listing, app: &str) -> Result<(), String> {
            self.app = app.to_owned();
            self.page = id.parse().unwrap_or(f64::NAN);
            self.page_url = listing.iter().find(|(i, _)| i == id).map_or(String::new(), |(_, u)| u.clone());
            self.attach_at = None;
            let seconds = self.options.seconds.clamp(0.0, 86_400.0);
            self.end_at = Some(Instant::now() + Duration::from_secs_f64(if seconds.is_nan() { 0.0 } else { seconds }));
            let mut argument = self.route();
            argument.push(("WIRApplicationIdentifierKey", string(&self.app)));
            argument.push(("WIRPageIdentifierKey", Plist::Number(self.page)));
            argument.push(("WIRAutomaticallyPause", Plist::Bool(false)));
            self.send("_rpc_forwardSocketSetup:", argument)
        }

        fn unattached(&self) -> bool {
            self.page == 0.0 || self.page.is_nan()
        }

        fn target(&mut self, j: &Value) -> Result<(), String> {
            let params = &j["params"];
            match j["method"].as_str() {
                Some("Target.targetCreated") => {
                    let info = &params["targetInfo"];
                    let id = info["targetId"].as_str().unwrap_or_default().to_owned();
                    if info["type"] == "page" && !id.is_empty() {
                        self.ask_page(&id, "Console.enable")?;
                        self.ask_page(&id, "Runtime.enable")?;
                        if self.options.reload && !self.reloaded {
                            self.reloaded = true;
                            self.ask_page(&id, "Page.reload")?;
                        }
                    }
                }
                Some("Target.dispatchMessageFromTarget") => {
                    let Some(inner) = params["message"].as_str().and_then(crate::js::parse) else { return Ok(()) };
                    match inner["method"].as_str() {
                        Some("Console.messageAdded") => {
                            let m = &inner["params"]["message"];
                            if m.is_object() {
                                self.lines.push(format_message(m));
                            }
                        }
                        Some("Runtime.exceptionThrown") => {
                            let text = &inner["params"]["exceptionDetails"]["text"];
                            let text = if text.is_null() { "uncaught exception".to_owned() } else { display(text) };
                            self.lines.push(format!("[error] {text}"));
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
            Ok(())
        }

        fn message(&mut self, m: &Plist) -> Result<(), String> {
            let selector = m.get("__selector").and_then(Plist::as_str);
            let empty = Plist::Dict(Vec::new());
            let a = m.get("__argument").unwrap_or(&empty);
            if selector == Some("_rpc_applicationSentListing:") && self.unattached() {
                let listing: Listing = match a.get("WIRListingKey") {
                    Some(Plist::Dict(d)) => d
                        .iter()
                        .map(|(k, v)| (k.clone(), v.get("WIRURLKey").and_then(Plist::as_str).unwrap_or("").to_owned()))
                        .collect(),
                    _ => Vec::new(),
                };
                if listing.is_empty() {
                    return Ok(());
                }
                let url = self.options.url.clone().filter(|u| !u.is_empty());
                let slashless = |s: &str| s.strip_suffix('/').unwrap_or(s).to_owned();
                let hit = url.as_ref().and_then(|u| {
                    listing.iter().find(|(_, page)| slashless(page) == slashless(u)).map(|(i, _)| i.clone())
                });
                let app = a.get("WIRApplicationIdentifierKey").and_then(Plist::as_str).unwrap_or("").to_owned();
                let newest = listing
                    .iter()
                    .filter_map(|(i, _)| i.parse::<i64>().ok())
                    .max()
                    .map_or_else(|| "NaN".to_owned(), |n| n.to_string());
                if hit.is_some() || url.is_none() {
                    self.attach(&hit.unwrap_or(newest), &listing, &app)?;
                } else if !self.grace_used {
                    // The page may have redirected: after a while take the newest.
                    self.grace_used = true;
                    self.grace = Some((Instant::now() + REDIRECT_GRACE, listing, app));
                }
            } else if selector == Some("_rpc_applicationSentData:") {
                if let Some(Plist::Data(d)) = a.get("WIRMessageDataKey") {
                    if let Some(j) = crate::js::parse(&String::from_utf8_lossy(d)) {
                        self.target(&j)?;
                    }
                }
            }
            Ok(())
        }

        fn run(mut self) -> Result<ConsoleCapture, String> {
            let connection = self.connection.clone();
            let hello = || vec![("WIRConnectionIdentifierKey", string(&connection))];
            self.send("_rpc_reportIdentifier:", hello())?;
            self.send("_rpc_getConnectedApplications:", hello())?;
            let mut inbox = Vec::new();
            let mut chunk = [0u8; 16 * 1024];
            let mut closed = false;
            loop {
                let now = Instant::now();
                if let Some((at, listing, app)) = self.grace.take() {
                    if now >= at {
                        if self.unattached() {
                            let newest = listing
                                .iter()
                                .filter_map(|(i, _)| i.parse::<i64>().ok())
                                .max()
                                .map_or_else(|| "NaN".to_owned(), |n| n.to_string());
                            self.attach(&newest, &listing, &app)?;
                        }
                    } else {
                        self.grace = Some((at, listing, app));
                    }
                }
                if self.attach_at.is_some_and(|at| now >= at) {
                    return Err("no Safari page is visible to the Web Inspector".into());
                }
                if self.end_at.is_some_and(|at| now >= at) {
                    return Ok(ConsoleCapture { page: self.page_url, lines: self.lines });
                }
                let next = [self.attach_at, self.end_at, self.grace.as_ref().map(|g| g.0)].into_iter().flatten().min();
                let wait = next
                    .map_or(Duration::from_millis(100), |n| n.saturating_duration_since(now))
                    .max(Duration::from_millis(1));
                if closed {
                    std::thread::sleep(wait);
                    continue;
                }
                self.socket.set_read_timeout(Some(wait)).map_err(|e| e.to_string())?;
                match self.socket.read(&mut chunk) {
                    Ok(0) => closed = true,
                    Ok(n) => {
                        inbox.extend_from_slice(&chunk[..n]);
                        while let Some(head) = inbox.first_chunk::<4>() {
                            let n = u32::from_be_bytes(*head) as usize;
                            if n > MAX_MESSAGE {
                                return Err("oversized Web Inspector message".into());
                            }
                            if inbox.len() < 4 + n {
                                break;
                            }
                            let message = bplist::decode(&inbox[4..4 + n]);
                            inbox.drain(..4 + n);
                            if let Ok(message) = message {
                                self.message(&message)?;
                            }
                        }
                    }
                    Err(e)
                        if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted) => {
                    }
                    Err(e) => return Err(e.to_string()),
                }
            }
        }
    }

    fn display(v: &Value) -> String {
        v.as_str().map_or_else(|| v.to_string(), str::to_owned)
    }

    fn format_message(m: &Value) -> String {
        let field = |k: &str, default: &str| {
            let v = &m[k];
            if v.is_null() {
                default.to_owned()
            } else {
                display(v)
            }
        };
        let truthy = |v: &Value| !(v.is_null() || v == false || v == 0 || v == "");
        let location = if truthy(&m["url"]) {
            let line = if truthy(&m["line"]) { format!(":{}", display(&m["line"])) } else { String::new() };
            format!(" ({}{line})", display(&m["url"]))
        } else {
            String::new()
        };
        format!("[{}] {}{location}", field("level", "log"), field("text", ""))
    }

    /// `captureConsole`: attaches to the page at `url`, else the newest, and
    /// returns its console lines for `seconds`. Blocks.
    pub fn capture_console(socket_path: &str, options: &CaptureOptions) -> Result<ConsoleCapture, String> {
        let attach_at = Some(Instant::now() + ATTACH_WAIT);
        let socket = UnixStream::connect(socket_path).map_err(|e| e.to_string())?;
        Session {
            socket,
            options: options.clone(),
            connection: uuid(),
            sender: uuid(),
            app: String::new(),
            page: 0.0,
            page_url: String::new(),
            sequence: 0,
            reloaded: false,
            lines: Vec::new(),
            attach_at,
            end_at: None,
            grace: None,
            grace_used: false,
        }
        .run()
    }
}
