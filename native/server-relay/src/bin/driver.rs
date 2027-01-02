//! Runs the library from `parity.test.ts`: one JSON question per line on stdin,
//! one JSON answer per line on stdout. Not a server.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_relay::client::*;
use topics_server_relay::phone::bplist::{self, Plist};
use topics_server_relay::phone::{self, CaptureOptions, ConsoleCapture, PhoneEnv, RunOptions, RunResult, Signal};
use topics_server_relay::protocol::*;
use topics_server_relay::proxy::*;
use topics_server_relay::ws::{self, WsClose};
use topics_server_relay::{config, crypto, http, identity, js};

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}

fn opt<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v[k].as_str()
}

fn num(v: &Value, k: &str) -> Option<u64> {
    v[k].as_u64()
}

fn unhex(h: &str) -> Vec<u8> {
    (0..h.len() / 2).filter_map(|i| u8::from_str_radix(h.get(i * 2..i * 2 + 2)?, 16).ok()).collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `{"t": "..."}` for text, `{"b": "<hex>"}` for bytes.
fn data(v: &Value) -> Data {
    match v["t"].as_str() {
        Some(t) => Data::Text(t.into()),
        None => Data::Binary(unhex(s(v, "b"))),
    }
}

fn data_value(d: &Data) -> Value {
    match d {
        Data::Text(t) => json!({ "t": t }),
        Data::Binary(b) => json!({ "b": hex(b) }),
    }
}

fn headers(v: &Value) -> http::Headers {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|p| (p[0].as_str().unwrap_or_default().into(), p[1].as_str().unwrap_or_default().into()))
        .collect()
}

fn pairs(h: &[(String, String)]) -> Value {
    h.iter().map(|(n, v)| json!([n, v])).collect()
}

fn with(mut o: Value, k: &str, v: Option<impl Into<Value>>) -> Value {
    if let Some(v) = v {
        o[k] = v.into();
    }
    o
}

fn outcome(o: Outcome) -> Value {
    let encoded = |mut v: Value, d: Data| {
        match d {
            Data::Text(t) => {
                v["e"] = "u".into();
                v["dati"] = t.into();
            }
            Data::Binary(b) => {
                v["e"] = "b".into();
                v["dati"] = hex(&b).into();
            }
        }
        v
    };
    match o {
        Outcome::Open { s, k, h, channel } => {
            let v = with(json!({"esito": "aperto", "s": s, "k": k}), "h", h);
            with(v, "canale", channel.then_some(true))
        }
        Outcome::Partial { s, bytes } => json!({"esito": "parziale", "s": s, "byte": bytes}),
        Outcome::Complete { s, k, h, data } => {
            encoded(with(json!({"esito": "completo", "s": s, "k": k}), "h", h), data)
        }
        Outcome::Message { s, k, data, bytes } => {
            encoded(json!({"esito": "messaggio", "s": s, "k": k, "byte": bytes}), data)
        }
        Outcome::Credit { s, c } => json!({"esito": "credito", "s": s, "c": c}),
        Outcome::Closed { s, reason } => json!({"esito": "chiuso", "s": s, "motivo": reason.as_str()}),
        Outcome::Error { s, reason } => json!({"esito": "errore", "s": s, "motivo": reason.as_str()}),
    }
}

fn frames(list: &[Frame]) -> Value {
    list.iter().map(Frame::to_json).collect()
}

fn plist(v: &Value) -> Plist {
    match v {
        Value::Null => Plist::Null,
        Value::Bool(b) => Plist::Bool(*b),
        Value::Number(n) => Plist::Number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => Plist::String(s.clone()),
        Value::Array(a) => Plist::Array(a.iter().map(plist).collect()),
        Value::Object(o) => match o.get("$data").and_then(Value::as_str) {
            Some(h) => Plist::Data(unhex(h)),
            None => Plist::Dict(o.iter().map(|(k, v)| (k.clone(), plist(v))).collect()),
        },
    }
}

fn plist_value(p: &Plist) -> Value {
    match p {
        Plist::Null => Value::Null,
        Plist::Bool(b) => (*b).into(),
        Plist::Number(n) if n.fract() == 0.0 && n.abs() < 9e15 => (*n as i64).into(),
        Plist::Number(n) => serde_json::Number::from_f64(*n).map_or(Value::Null, Value::Number),
        Plist::Data(d) => json!({ "$data": hex(d) }),
        Plist::String(s) => s.as_str().into(),
        Plist::Array(a) => a.iter().map(plist_value).collect(),
        Plist::Dict(d) => Value::Object(d.iter().map(|(k, v)| (k.clone(), plist_value(v))).collect()),
    }
}

// ── The proxy against a scripted local side ─────────────────────────────────

type Journal = Arc<Mutex<Vec<Value>>>;

struct FakeLocal {
    journal: Journal,
    /// Kind of each task, by creation order (the ids of the proxy).
    throwing: bool,
}

struct FakeTask(Journal, u64);

impl LocalTask for FakeTask {
    fn cancel(&mut self) {
        log(&self.0, json!(["cancel", self.1]));
    }
}

struct FakeSocket(Journal, u64);

impl LocalSocket for FakeSocket {
    fn send(&mut self, d: Data) -> bool {
        log(&self.0, json!(["ws-send", self.1, data_value(&d)]));
        true
    }

    fn close(&mut self, with: Option<WsClose>) {
        let how = with.map_or(Value::Null, |c| json!([c.code, c.reason]));
        log(&self.0, json!(["ws-close", self.1, how]));
    }
}

fn log(journal: &Journal, v: Value) {
    if let Ok(mut j) = journal.lock() {
        j.push(v);
    }
}

impl Local for FakeLocal {
    fn request(&mut self, id: TaskId, r: LocalRequest) -> Box<dyn LocalTask> {
        let mut h: Vec<(String, String)> =
            r.headers.iter().map(|(n, v)| (n.clone(), v.iter().map(|b| char::from(*b)).collect())).collect();
        h.sort();
        log(&self.journal, json!(["fetch", id, r.method, r.url, pairs(&h), r.body.map(|b| hex(&b))]));
        Box::new(FakeTask(self.journal.clone(), id))
    }

    fn socket(&mut self, id: TaskId, r: LocalSocketRequest) -> Option<Box<dyn LocalSocket>> {
        log(&self.journal, json!(["socket", id, r.url, pairs(&r.headers), r.protocols]));
        if self.throwing {
            return None;
        }
        Some(Box::new(FakeSocket(self.journal.clone(), id)))
    }
}

fn options(v: &Value) -> ProxyOptions {
    let mut o = ProxyOptions {
        tunnel_port: num(v, "portaTunnel").map(|p| p as u32),
        tunnel_tls: v["tunnelTls"] == true,
        ..ProxyOptions::default()
    };
    let set = |slot: &mut usize, k: &str| {
        if let Some(n) = num(v, k) {
            *slot = n as usize;
        }
    };
    set(&mut o.max_frame, "max");
    set(&mut o.max_streams, "maxStream");
    set(&mut o.max_stream_bytes, "maxByteStream");
    set(&mut o.max_in_flight, "maxInVolo");
    set(&mut o.max_sockets, "maxSocket");
    set(&mut o.max_sessions, "maxSessioni");
    set(&mut o.device_reserve, "riservaDevice");
    set(&mut o.backlog_max, "arretratoMax");
    if let Some(c) = v["credito"].as_i64() {
        o.credit = c;
    }
    o
}

fn scenario(q: &Value) -> Value {
    let journal: Journal = Journal::default();
    let local = FakeLocal { journal: journal.clone(), throwing: q["options"]["socketThrows"] == true };
    let out = journal.clone();
    let send = move |sid: &str, payload: String| log(&out, json!(["frame", sid, payload]));
    let mut proxy = ProxyTube::new(options(&q["options"]), local, send, Arc::new(|_| {}));
    for step in q["steps"].as_array().into_iter().flatten() {
        let sid = s(step, "sid");
        let id = num(step, "id").unwrap_or(0);
        match s(step, "do") {
            "joined" => proxy.guest_joined(sid, Role::parse(s(step, "role")).unwrap_or(Role::Guest)),
            "left" => proxy.guest_left(sid),
            "closeAll" => proxy.close_all(),
            "frame" => {
                if let Some(f) = read_frame(&step["frame"]) {
                    proxy.receive_frame(sid, &f);
                }
            }
            "head" => {
                let status = num(step, "status").unwrap_or(200) as u16;
                proxy.local_event(id, LocalEvent::Head { status, headers: headers(&step["headers"]) });
            }
            "chunk" => proxy.local_event(id, LocalEvent::Chunk(unhex(s(step, "hex")))),
            "end" => proxy.local_event(id, LocalEvent::End),
            "fail" => proxy.local_event(id, LocalEvent::Failed),
            "wsopen" => {
                let protocol = opt(step, "protocol").map(str::to_owned);
                proxy.local_event(id, LocalEvent::SocketOpen { protocol });
            }
            "wsmsg" => proxy.local_event(id, LocalEvent::SocketMessage(data(&step["data"]))),
            // What a real socket does on a failed handshake: error, then close.
            "wserror" => proxy.local_event(id, LocalEvent::SocketFailed),
            "wsclose" => {
                let code = num(step, "code").unwrap_or(1000) as u16;
                proxy.local_event(id, LocalEvent::SocketClosed { code, reason: s(step, "reason").into() });
            }
            "state" => {
                let v = json!([
                    "state",
                    proxy.sessions_open(),
                    proxy.in_flight(sid),
                    proxy.socket_count(sid),
                    proxy.role(sid).map(Role::as_str)
                ]);
                log(&journal, v);
            }
            other => log(&journal, json!(["unknown step", other])),
        }
    }
    let out = journal.lock().map(|j| j.clone()).unwrap_or_default();
    Value::Array(out)
}

// ── The real client ─────────────────────────────────────────────────────────

struct Store {
    links: HashMap<String, Value>,
    refs: Vec<String>,
    opened: Journal,
}

impl ShareStore for Store {
    fn find_link(&self, share_ref: &str) -> Option<ShareLink> {
        let l = self.links.get(share_ref)?;
        Some(ShareLink {
            share_ref: share_ref.into(),
            key: s(l, "key").into(),
            resource_type: s(l, "resourceType").into(),
            resource_id: s(l, "resourceId").into(),
            expires_at: l["expiresAt"].as_i64().unwrap_or(0),
            revoked_at: l["revokedAt"].as_i64(),
        })
    }

    fn serve<'a>(&'a self, link: &'a ShareLink) -> ServeFuture<'a> {
        let reply = Reply { status: 200, body: json!({ "id": link.resource_id }) };
        Box::pin(async move { Some(reply) })
    }

    fn mark_opened(&self, share_ref: &str) {
        log(&self.opened, share_ref.into());
    }

    fn active_share_refs(&self) -> Vec<String> {
        self.refs.clone()
    }
}

fn client(q: &Value, opened: Journal, logs: Journal) -> Result<RelayClient, ClientError> {
    let store = Store {
        links: q["links"].as_object().map(|o| o.clone().into_iter().collect()).unwrap_or_default(),
        refs: q["refs"].as_array().into_iter().flatten().filter_map(|r| r.as_str().map(str::to_owned)).collect(),
        opened,
    };
    let base = opt(q, "baseUrl").map(str::to_owned);
    let mut o = ClientOptions::new(base, s(q, "relayId").into(), s(q, "secret").into());
    o.proxy = options(&q["options"]);
    o.log = Arc::new(move |m| log(&logs, m.into()));
    RelayClient::new(o, Arc::new(store))
}

// ── The phone tool against a scripted environment ───────────────────────────

struct FakePhone {
    q: Value,
    journal: Journal,
}

impl PhoneEnv for FakePhone {
    fn platform(&self) -> String {
        s(&self.q, "platform").into()
    }
    fn run(&self, cmd: &[String], options: RunOptions) -> std::io::Result<RunResult> {
        let line = cmd.join(" ");
        log(&self.journal, json!(["run", cmd, options.timeout_ms, options.stdout_file.is_some()]));
        for rule in self.q["rules"].as_array().into_iter().flatten() {
            if line.contains(s(rule, "match")) {
                if let Some(message) = opt(rule, "throws") {
                    return Err(std::io::Error::other(message.to_owned()));
                }
                let code = rule["code"].as_i64().unwrap_or(0) as i32;
                return Ok(RunResult { code, stdout: s(rule, "stdout").into(), stderr: s(rule, "stderr").into() });
            }
        }
        Ok(RunResult::default())
    }
    fn spawn(&self, cmd: &[String], max_seconds: f64) -> std::io::Result<u32> {
        log(&self.journal, json!(["spawn", cmd, max_seconds]));
        // A pid that exists nowhere: the Bun side of the test signals it too.
        Ok(999_999_999)
    }
    fn signal(&self, _pid: u32, _signal: Signal) {}
    fn media_dir(&self) -> PathBuf {
        PathBuf::from(s(&self.q, "mediaDir"))
    }
    fn state_dir(&self) -> PathBuf {
        PathBuf::from(s(&self.q, "stateDir"))
    }
    fn has_playwright_webkit(&self) -> bool {
        self.q["webkit"] == true
    }
    fn playwright_module(&self) -> Option<String> {
        opt(&self.q, "playwright").map(str::to_owned)
    }
    fn inspect_console(&self, udid: &str, o: &CaptureOptions) -> Option<Result<ConsoleCapture, String>> {
        let i = &self.q["inspector"];
        if i.is_null() {
            return None;
        }
        log(&self.journal, json!(["inspect", udid, o.url, o.seconds, o.reload]));
        Some(match opt(i, "error") {
            Some(e) => Err(e.into()),
            None => Ok(ConsoleCapture {
                page: s(i, "page").into(),
                lines: i["lines"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|l| l.as_str().map(str::to_owned))
                    .collect(),
            }),
        })
    }
    fn sleep(&self, seconds: f64) {
        log(&self.journal, json!(["sleep", seconds]));
    }
    fn load_per_core(&self) -> Option<f64> {
        self.q["load"].as_f64()
    }
    fn now(&self) -> u64 {
        1
    }
}

// ── Dispatch ────────────────────────────────────────────────────────────────

#[derive(Default)]
struct State {
    reassembler: Option<Reassembler>,
    channel: Option<ChannelWriter>,
    client: Option<RelayClient>,
    opened: Journal,
    logs: Journal,
}

fn answer(q: &Value, state: &mut State, runtime: &tokio::runtime::Runtime) -> Value {
    let raw = opt(q, "raw");
    let now = q["now"].as_i64().unwrap_or(0);
    match s(q, "fn") {
        "readMessage" => read_message(&q["value"]).map_or(Value::Null, |m| m.to_value()),
        "envelope" => read_message(&q["value"]).map_or(Value::Null, |m| envelope(&m)),
        "readFrame" => read_frame(&q["value"]).map_or(Value::Null, |f| f.to_value()),
        "readFramePayload" => read_frame_payload(s(q, "raw")).map_or(Value::Null, |f| f.to_json().into()),
        "toBase64url" => to_base64url(&unhex(s(q, "hex"))).into(),
        "fromBase64url" => from_base64url(s(q, "raw")).map_or(Value::Null, |b| hex(&b).into()),
        "splitText" => split_text(s(q, "raw"), num(q, "max").unwrap_or(0) as usize).into(),
        "splitBinary" => split_binary(&unhex(s(q, "hex")), num(q, "max").unwrap_or(0) as usize).into(),
        "composeStream" => {
            let d = (!q["data"].is_null()).then(|| data(&q["data"]));
            let max = num(q, "max").map_or(BYTES_PER_FRAME, |m| m as usize);
            frames(&compose_stream(num(q, "s").unwrap_or(0), s(q, "k"), opt(q, "h"), d.as_ref(), max))
        }
        "streams" => {
            let side = if s(q, "side") == "host" { Side::Host } else { Side::Guest };
            let mut c = StreamCounter::new(side);
            json!([c.next(), c.next(), c.next(), side_of_stream(num(q, "s").unwrap_or(0)) == Side::Host])
        }
        "reassembler" => {
            let side = if s(q, "remote") == "host" { Side::Host } else { Side::Guest };
            let mut r = Reassembler::with_limits(
                side,
                num(q, "maxStream").map_or(64, |n| n as usize),
                num(q, "maxByteStream").map_or(16 * 1024 * 1024, |n| n as usize),
            );
            let out: Vec<Value> = q["steps"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|step| {
                    if let Some(n) = num(step, "forget") {
                        r.forget(n);
                        return json!(r.open_count());
                    }
                    read_frame(step).map_or(Value::Null, |f| json!([outcome(r.receive(&f)), r.open_count()]))
                })
                .collect();
            state.reassembler = Some(r);
            out.into()
        }
        "channel" => {
            let mut c = ChannelWriter::new(
                num(q, "s").unwrap_or(0),
                num(q, "max").map_or(BYTES_PER_FRAME, |n| n as usize),
                q["credit"].as_i64().unwrap_or(INITIAL_CREDIT),
                num(q, "backlog").map_or(BACKLOG_MAX, |n| n as usize),
            );
            let out: Vec<Value> = q["steps"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|step| {
                    let mut out = Vec::new();
                    let mut sent = Value::Null;
                    match s(step, "do") {
                        "open" => c.open(s(step, "k"), opt(step, "h"), &mut out),
                        "send" => sent = c.send(data(&step["data"]), &mut out).as_str().into(),
                        "reload" => c.reload(num(step, "c").unwrap_or(0), &mut out),
                        _ => c.close(Reason::parse(s(step, "reason")).unwrap_or(Reason::Aborted), &mut out),
                    }
                    json!([sent, frames(&out), c.credit(), c.queued(), c.queued_bytes(), c.flowing(), c.is_closed()])
                })
                .collect();
            state.channel = Some(c);
            out.into()
        }
        "creditFor" => {
            let bytes = num(q, "bytes").unwrap_or(0) as usize;
            json!([message_cost(bytes), credit_for(num(q, "s").unwrap_or(0), bytes).to_json()])
        }
        "requestHeaders" => pairs(&http::request_headers(&headers(&q["value"]))),
        "responseHeaders" => pairs(&http::response_headers(&headers(&q["value"]))),
        "upgradeHeaders" => pairs(&ws::upgrade_headers(&headers(&q["value"]))),
        "acceptableIp" => http::acceptable_ip(s(q, "raw")).into(),
        "resolveLocalUrl" => q["port"]
            .as_u64()
            .and_then(|p| http::resolve_local_url(u32::try_from(p).ok()?, s(q, "raw"), q["tls"] == true))
            .map_or(Value::Null, |u| u.to_string().into()),
        "readRequestHead" => http::read_request_head(raw).map_or(Value::Null, |h| h.to_json().into()),
        "readResponseHead" => http::read_response_head(raw).map_or(Value::Null, |h| h.to_json().into()),
        "readWsHead" => ws::read_ws_head(raw).map_or(Value::Null, |h| h.to_json().into()),
        "readWsOpenedHead" => ws::read_ws_opened_head(raw).map_or(Value::Null, |h| h.to_json().into()),
        "readWsClosedHead" => ws::read_ws_closed_head(raw).map_or(Value::Null, |w| ws::ws_closed_head(w).into()),
        "readWsClose" => {
            let d = (!q["data"].is_null()).then(|| data(&q["data"]));
            ws::read_ws_close(d.as_ref()).map_or(Value::Null, |c| c.to_json().into())
        }
        "sendableCode" => ws::sendable_code(num(q, "code").unwrap_or(0) as u16).into(),
        "newKey" => crypto::new_key().map_or(Value::Null, Value::from),
        "seal" => crypto::seal(s(q, "key"), s(q, "raw")).map_or(Value::Null, Value::from),
        "open" => crypto::open(s(q, "key"), s(q, "raw")).map_or(Value::Null, Value::from),
        "composeLink" => crypto::compose_link(s(q, "base"), s(q, "relayId"), s(q, "ref"), s(q, "key"))
            .map_or(Value::Null, Value::from),
        "createIdentity" => {
            identity::create_identity().map_or(Value::Null, |i| json!({"relayId": i.relay_id, "segreto": i.secret}))
        }
        "createHostProof" => {
            identity::create_host_proof(s(q, "secret"), s(q, "relayId"), now).map_or(Value::Null, Value::from)
        }
        "verifyHostProof" => identity::verify_host_proof(s(q, "raw"), s(q, "relayId"), now).into(),
        "relayIdFromDigest" => identity::relay_id_from_digest(&unhex(s(q, "hex"))).into(),
        "hostProofPayload" => hex(&identity::host_proof_payload(s(q, "relayId"), now)).into(),
        "encodeHostProof" => identity::encode_host_proof(now, &unhex(s(q, "pk")), &unhex(s(q, "sig"))).into(),
        "relayUrl" => config::relay_url(raw).map_or(Value::Null, Value::from),
        f @ ("relayConfig" | "relaySecret" | "installationId") => {
            let dirs = config::Dirs { state: s(q, "state").into(), secrets: s(q, "secrets").into() };
            let warnings = Journal::default();
            let sink = warnings.clone();
            let warn = move |m: &str| log(&sink, m.into());
            let out = match f {
                "relayConfig" => config::read_relay_config(opt(q, "url"), &dirs, &warn).map(
                    |c| json!({"baseUrl": c.base_url, "installationId": c.installation_id, "relayId": c.relay_id}),
                ),
                "relaySecret" => config::read_relay_secret(&dirs, &warn).map(Value::from),
                _ => config::read_installation_id(&dirs, &warn).map(Value::from),
            };
            let count = warnings.lock().map_or(0, |w| w.len());
            json!({"value": out.ok(), "warnings": count})
        }
        "proxy" => scenario(q),
        "clientStart" => {
            let _guard = runtime.enter();
            state.opened = Journal::default();
            state.logs = Journal::default();
            match client(q, state.opened.clone(), state.logs.clone()).and_then(|c| c.start().map(|()| c)) {
                Ok(c) => {
                    state.client = Some(c);
                    true.into()
                }
                Err(e) => e.to_string().into(),
            }
        }
        "clientStatus" => match &state.client {
            Some(c) => {
                let shot = runtime.block_on(c.snapshot(&[s(q, "sid")]));
                json!({
                    "connected": c.connected(),
                    "sessions": shot.sessions,
                    "sockets": shot.sockets.first().map_or(0, |x| x.1),
                    "opened": state.opened.lock().map(|j| j.clone()).unwrap_or_default(),
                    "logs": state.logs.lock().map(|j| j.clone()).unwrap_or_default(),
                })
            }
            None => Value::Null,
        },
        "clientStop" => {
            // The handle stays: the test asks for the status after stopping.
            if let Some(c) = &state.client {
                runtime.block_on(c.stop());
            }
            true.into()
        }
        "encodePlist" => bplist::encode(&plist(&q["value"])).map_or_else(|e| json!({"error": e.0}), |b| json!(hex(&b))),
        "decodePlist" => {
            bplist::decode(&unhex(s(q, "hex"))).map_or_else(|e| json!({"error": e.0}), |p| plist_value(&p))
        }
        "capture" => {
            let o = CaptureOptions {
                url: opt(q, "url").map(str::to_owned),
                seconds: q["seconds"].as_f64().unwrap_or(1.0),
                reload: q["reload"] == true,
            };
            match phone::inspector::capture_console(s(q, "socket"), &o) {
                Ok(c) => json!({"page": c.page, "lines": c.lines}),
                Err(e) => json!({ "error": e }),
            }
        }
        "findSocket" => {
            let run = |cmd: &[&str]| {
                let line = cmd.join(" ");
                let rule = q["rules"].as_array().into_iter().flatten().find(|r| line.contains(s(r, "match")));
                Ok(rule.map_or((0, String::new()), |r| (r["code"].as_i64().unwrap_or(0) as i32, s(r, "stdout").into())))
            };
            phone::inspector::find_inspector_socket(run, s(q, "udid")).ok().flatten().map_or(Value::Null, Value::from)
        }
        "webkitScript" => {
            phone::webkit_script(s(q, "url"), s(q, "out"), q["waitMs"].as_f64().unwrap_or(0.0), s(q, "playwright"))
                .into()
        }
        "backendNotes" => ["ios-simulator", "android-emulator", "webkit-playwright", "cloud"]
            .iter()
            .zip([
                phone::Backend::IosSimulator,
                phone::Backend::AndroidEmulator,
                phone::Backend::WebkitPlaywright,
                phone::Backend::Cloud,
            ])
            .map(|(k, b)| (k.to_string(), Value::from(b.note())))
            .collect::<serde_json::Map<_, _>>()
            .into(),
        "pickBackend" => {
            let env = FakePhone { q: q.clone(), journal: Journal::default() };
            match phone::pick_backend(&env, opt(q, "backend"), opt(q, "device")) {
                Ok(b) => b.as_str().into(),
                Err(e) => json!({ "error": e }),
            }
        }
        "phoneTest" => {
            let env = FakePhone { q: q.clone(), journal: Journal::default() };
            let calls: Vec<Value> = q["calls"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|p| {
                    let params = phone::Params {
                        action: phone::Action::parse(s(p, "action")),
                        url: opt(p, "url").map(str::to_owned),
                        device: opt(p, "device").map(str::to_owned),
                        backend: opt(p, "backend").map(str::to_owned),
                        seconds: p["seconds"].as_f64(),
                    };
                    phone::phone_test(&env, &params).map_or_else(|e| json!({"error": e.to_string()}), Value::from)
                })
                .collect();
            let journal = env.journal.lock().map(|j| j.clone()).unwrap_or_default();
            json!({"replies": calls, "journal": journal})
        }
        other => json!({ "unknown": other }),
    }
}

fn main() -> std::io::Result<()> {
    let runtime = tokio::runtime::Runtime::new()?;
    let mut state = State::default();
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let reply = match js::parse(&line?) {
            Some(q) => answer(&q, &mut state, &runtime),
            None => json!({"unknown": "bad question"}),
        };
        let mut out = stdout.lock();
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}
