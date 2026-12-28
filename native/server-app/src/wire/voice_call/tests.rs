//! Calls and voice routes against fake providers: no socket leaves the process,
//! no request reaches a paid API.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc;
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;
use topics_server_providers::ChatRole;
use topics_server_relay::client::{Incoming, Outgoing, Thread};
use topics_server_voice_call::socket::{Frame, Out, Socket};

use super::bridge::{serve, LineDialer};
use super::http::{Boxed, Http, HttpAnswer, HttpRequest};
use super::stt::{self, Audio};
use super::{lock, request_of, VoiceCalls};

struct FakeLine {
    sent: mpsc::UnboundedReceiver<Outgoing>,
    events: mpsc::UnboundedSender<Incoming>,
}

#[derive(Default)]
struct FakeDialer(Mutex<Vec<FakeLine>>);

impl LineDialer for FakeDialer {
    fn dial(&self, _url: String) -> Thread {
        let (outgoing, sent) = mpsc::unbounded_channel();
        let (events, incoming) = mpsc::unbounded_channel();
        lock(&self.0).push(FakeLine { sent, events });
        Thread { outgoing, incoming }
    }
}

/// Answers by the address asked, and keeps what was asked.
#[derive(Default)]
struct FakeHttp {
    answers: Vec<(&'static str, u16, &'static str)>,
    asked: Mutex<Vec<HttpRequest>>,
}

impl Http for FakeHttp {
    fn send(&self, request: HttpRequest) -> Boxed<Result<HttpAnswer, String>> {
        let answer = self.answers.iter().find(|a| request.url.contains(a.0)).map(|a| HttpAnswer { status: a.1, body: a.2.into() });
        lock(&self.asked).push(request);
        Box::pin(async move { answer.ok_or_else(|| "no network in tests".into()) })
    }
}

fn calls(env: &[(&str, String)], http: FakeHttp, dialer: Arc<FakeDialer>) -> Arc<VoiceCalls> {
    let env: HashMap<String, String> = env.iter().map(|(k, v)| (k.to_string(), v.clone())).collect();
    Arc::new(VoiceCalls::new(Arc::new(http), dialer, Arc::new(move || env.clone())))
}

/// A folder with the people tables and the fillers already made.
fn home(name: &str) -> (PathBuf, PathBuf) {
    let dir = std::env::temp_dir().join(format!("voice-wire-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let fillers = dir.join("voice/fillers/Algenib");
    std::fs::create_dir_all(&fillers).unwrap();
    for i in 0..7 {
        std::fs::write(fillers.join(format!("{i}.pcm")), [0u8; 640]).unwrap();
    }
    let database = dir.join("app.db");
    let db = Connection::open(&database).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE people (id TEXT PRIMARY KEY, revoked_at INTEGER);
         CREATE TABLE devices (id TEXT PRIMARY KEY, person_id TEXT, revoked_at INTEGER);
         CREATE TABLE installation_owners (person_id TEXT PRIMARY KEY);
         INSERT INTO people VALUES ('p1', NULL);
         INSERT INTO installation_owners VALUES ('p1');
         INSERT INTO devices VALUES ('phone', 'p1', NULL);",
    )
    .unwrap();
    (dir, database)
}

struct Call {
    state: Arc<VoiceCalls>,
    dialer: Arc<FakeDialer>,
    inbound: mpsc::Sender<Frame>,
    out: mpsc::UnboundedReceiver<Out>,
    task: tokio::task::JoinHandle<()>,
    database: PathBuf,
    saw_close: bool,
}

impl Call {
    fn open(name: &str) -> Self {
        let (dir, database) = home(name);
        let dialer = Arc::new(FakeDialer::default());
        let env = [("GEMINI_API_KEY", "test-key".to_string()), ("TOPICS_HOME", dir.to_string_lossy().into_owned())];
        let state = calls(&env, FakeHttp::default(), dialer.clone());
        let (inbound, frames) = mpsc::channel(16);
        let (send, out) = mpsc::unbounded_channel();
        let socket = Socket { out: send, queued: Arc::new(AtomicUsize::new(0)) };
        let db = Db::new(Some(database.clone()), Vec::new());
        let task = tokio::spawn(serve(state.clone(), db, None, Some("phone".into()), frames, socket));
        Self { state, dialer, inbound, out, task, database, saw_close: false }
    }

    /// A call with its line to Gemini up.
    async fn started(name: &str) -> Self {
        let call = Self::open(name);
        let start = r#"{"type":"start","name":"Test","direction":{"kind":"incoming"},"record":false}"#;
        call.inbound.send(Frame::Text(start.into())).await.unwrap();
        for _ in 0..200 {
            if !lock(&call.dialer.0).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let lines = lock(&call.dialer.0);
        assert_eq!(lines.len(), 1, "one line to Gemini");
        lines[0].events.send(Incoming::Open).unwrap();
        lines[0].events.send(Incoming::Text(r#"{"setupComplete":{}}"#.into())).unwrap();
        drop(lines);
        call
    }

    fn sql(&self, sql: &str) {
        Connection::open(&self.database).unwrap().execute_batch(sql).unwrap();
    }

    /// The frames until the close one, and its code.
    async fn closed(&mut self) -> (Vec<String>, u16, String) {
        let mut texts = Vec::new();
        let wait = async {
            while let Some(frame) = self.out.recv().await {
                match frame {
                    Out::Text(t) => texts.push(t),
                    Out::Binary(_) => {}
                    Out::Close(code, reason) => return (code, reason),
                }
            }
            (0, String::new())
        };
        let (code, reason) = tokio::time::timeout(Duration::from_secs(5), wait).await.expect("the socket was not closed");
        self.saw_close = true;
        (texts, code, reason)
    }

    /// The call is over: its task ended and its line to Gemini was closed.
    async fn assert_ended(mut self) {
        tokio::time::timeout(Duration::from_secs(5), &mut self.task).await.expect("the call still runs").unwrap();
        for line in lock(&self.dialer.0).iter_mut() {
            let mut closed = false;
            while let Ok(sent) = line.sent.try_recv() {
                closed |= matches!(sent, Outgoing::Close(_));
            }
            assert!(closed, "a line to Gemini stayed open");
        }
        // nothing leaves once the close frame did
        while let Ok(frame) = self.out.try_recv() {
            assert!(!self.saw_close || !matches!(frame, Out::Binary(_)), "audio after the close");
        }
        assert!(lock(&self.state.live).is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_revoked_device_loses_its_call() {
    let mut call = Call::started("revoke").await;
    call.inbound.send(Frame::Binary(vec![0; 1920])).await.unwrap();
    call.sql("UPDATE devices SET revoked_at = 1 WHERE id = 'phone'");
    let (_, code, reason) = call.closed().await;
    assert_eq!((code, reason.as_str()), (4003, "device revoked"));
    call.assert_ended().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_stops_being_the_owners_loses_its_call() {
    let mut call = Call::started("demote").await;
    call.sql("DELETE FROM installation_owners");
    assert_eq!(call.closed().await.1, 4003);
    call.assert_ended().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_revoke_can_end_the_call_at_once() {
    let mut call = Call::started("shortcut").await;
    call.state.close_device("another");
    call.state.close_device("phone");
    assert_eq!(call.closed().await.1, 4003);
    call.assert_ended().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_revoked_before_the_upgrade_opens_nothing() {
    let (dir, database) = home("early");
    Connection::open(&database).unwrap().execute_batch("UPDATE devices SET revoked_at = 1").unwrap();
    let dialer = Arc::new(FakeDialer::default());
    let state = calls(&[("TOPICS_HOME", dir.to_string_lossy().into_owned())], FakeHttp::default(), dialer.clone());
    let (_inbound, frames) = mpsc::channel(1);
    let (send, mut out) = mpsc::unbounded_channel();
    let socket = Socket { out: send, queued: Default::default() };
    serve(state, Db::new(Some(database), Vec::new()), None, Some("phone".into()), frames, socket).await;
    assert!(matches!(out.recv().await, Some(Out::Close(4003, _))));
    assert!(lock(&dialer.0).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_the_peer_ends_says_its_outcome_and_closes() {
    let mut call = Call::started("ended").await;
    call.inbound.send(Frame::Text(r#"{"type":"ended","why":"riattaccato"}"#.into())).await.unwrap();
    let (texts, code, _) = call.closed().await;
    assert_eq!(code, 1000);
    assert!(texts.iter().any(|t| t.starts_with(r#"{"type":"outcome","reason":"riattaccato""#)), "{texts:?}");
    call.assert_ended().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_socket_that_drops_ends_the_call() {
    let call = Call::started("drop").await;
    let Call { state, dialer, inbound, out, task, database, saw_close } = call;
    drop(inbound);
    Call { state, dialer, inbound: mpsc::channel(1).0, out, task, database, saw_close }.assert_ended().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn transcription_asks_the_engine_and_drops_the_noise_of_silence() {
    let env: stt::EnvMap = [("GROQ_API_KEY".to_string(), "test-key".to_string()), ("STT_PROVIDER".to_string(), "groq".to_string())].into();
    let fake = Arc::new(FakeHttp { answers: vec![("audio/transcriptions", 200, r#"{"text":" Thank you. "}"#)], ..Default::default() });
    let http: Arc<dyn Http> = fake.clone();
    let audio = Audio { bytes: vec![1, 2, 3], filename: "a.webm".into(), mime: "audio/webm".into() };
    let out = stt::transcribe(audio, &env, &Default::default(), &http).await.unwrap();
    assert_eq!(out["transcript"], "");
    assert_eq!(out["provider"], "groq");
    let asked = lock(&fake.asked);
    assert!(String::from_utf8_lossy(&asked[0].body).contains("name=\"model\"\r\n\r\nwhisper-large-v3-turbo"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejected_key_takes_its_engine_out_of_the_chain() {
    let env: stt::EnvMap = [("ELEVENLABS_API_KEY".to_string(), "dead-key-0000".to_string()), ("STT_PROVIDER".to_string(), "elevenlabs".to_string())].into();
    let http: Arc<dyn Http> = Arc::new(FakeHttp { answers: vec![("/v1/user", 401, "")], ..Default::default() });
    let keys = Default::default();
    let refused = stt::realtime_token(&env, &keys, &http).await.unwrap_err();
    assert_eq!(refused.0, 503);
    let caps = stt::capabilities(&env, &keys, &http).await;
    assert_eq!(caps["available"], false);
    let audio = Audio { bytes: vec![1], filename: "a.webm".into(), mime: "audio/webm".into() };
    assert_eq!(stt::transcribe(audio, &env, &keys, &http).await.unwrap_err().tried, 0);
}

#[test]
fn a_thought_is_asked_with_bun_s_messages_and_options() {
    let options = topics_server_voice_call::brain::think_options("m", "low");
    let (messages, options) = request_of("rules".into(), "phrase".into(), options).expect("options the providers read");
    assert_eq!(messages.iter().map(|m| (m.role, m.content.as_str())).collect::<Vec<_>>(), [(ChatRole::System, "rules"), (ChatRole::User, "phrase")]);
    assert_eq!((options.model.as_deref(), options.reasoning_effort.as_deref()), (Some("m"), Some("low")));
    assert_eq!((options.isolated, options.purpose.as_deref()), (Some(true), Some("voice-call")));
    assert_eq!(options.timeout_ms, Some(topics_server_voice_call::brain::THINK_MAX_MS));
}

#[test]
fn the_local_engine_is_the_one_the_variables_name() {
    let dir = std::env::temp_dir().join(format!("stt-local-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("models")).unwrap();
    let program = dir.join("own-program").to_string_lossy().into_owned();
    std::fs::write(&program, "p").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    std::fs::write(dir.join("own.bin"), "m").unwrap();
    std::fs::write(dir.join("models/ggml-base.bin"), "m").unwrap();
    let text = |p: std::path::PathBuf| p.to_string_lossy().into_owned();
    let env = |pairs: Vec<(&str, String)>| -> stt::EnvMap { pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect() };
    let named = stt::local_config(&env(vec![
        ("WHISPER_CLI_PATH", program.clone()),
        ("FFMPEG_PATH", program.clone()),
        ("WHISPER_MODEL_PATH", text(dir.join("own.bin"))),
        ("STT_LANGUAGE", "IT".into()),
    ]));
    assert_eq!((named.whisper.as_deref(), named.ffmpeg.as_deref()), (Some(std::path::Path::new(&program)), Some(std::path::Path::new(&program))));
    assert_eq!((named.model, named.language.as_deref()), (Some(dir.join("own.bin")), Some("it")));
    let folder = stt::local_config(&env(vec![("WHISPER_MODEL_DIR", text(dir.join("models")))]));
    assert_eq!(folder.model, Some(dir.join("models/ggml-base.bin")));
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cloud_transcription_is_asked_as_the_variables_say() {
    let env: stt::EnvMap = [("OPENAI_API_KEY", "k"), ("STT_PROVIDER", "openai"), ("OPENAI_BASE_URL", "http://own.invalid/v1/"), ("STT_PROMPT", "Topics, worktree")]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .into();
    let fake = Arc::new(FakeHttp { answers: vec![("audio/transcriptions", 200, r#"{"text":"hello there"}"#)], ..Default::default() });
    let http: Arc<dyn Http> = fake.clone();
    let audio = Audio { bytes: vec![1, 2, 3], filename: "a.webm".into(), mime: "audio/webm".into() };
    stt::transcribe(audio, &env, &Default::default(), &http).await.unwrap();
    let asked = lock(&fake.asked);
    assert_eq!(asked[0].url, "http://own.invalid/v1/audio/transcriptions");
    assert!(String::from_utf8_lossy(&asked[0].body).contains("name=\"prompt\"\r\n\r\nTopics, worktree"));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_key_of_deepgram_is_sent_and_an_empty_answer_keeps_the_audio() {
    let dump = std::env::temp_dir().join(format!("stt-dump-{}", std::process::id()));
    std::fs::create_dir_all(&dump).unwrap();
    let env: stt::EnvMap = [("DEEPGRAM_API_KEY", "dg-key".to_string()), ("STT_PROVIDER", "deepgram".to_string()), ("STT_DUMP_DIR", dump.to_string_lossy().into_owned())]
        .map(|(k, v)| (k.to_string(), v))
        .into();
    let fake = Arc::new(FakeHttp { answers: vec![("deepgram", 200, r#"{"results":{"channels":[{"alternatives":[{"transcript":""}]}]}}"#)], ..Default::default() });
    let http: Arc<dyn Http> = fake.clone();
    let audio = Audio { bytes: vec![9, 8, 7], filename: "a.webm".into(), mime: "audio/webm".into() };
    stt::transcribe(audio, &env, &Default::default(), &http).await.unwrap();
    assert!(lock(&fake.asked)[0].headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("authorization") && v.contains("dg-key")));
    let kept: Vec<_> = std::fs::read_dir(&dump).unwrap().flatten().map(|f| std::fs::read(f.path()).unwrap()).collect();
    assert_eq!(kept, [vec![9, 8, 7]]);
    let _ = std::fs::remove_dir_all(dump);
}
