//! What a cut answer says to the person, and who sends the message again.

use super::*;

/// The error at the end of the answer and its text, as the window reads them.
fn last_error(app: &App) -> String {
    let blocks = app.ctx.db.read_blocking(|db| db.query_row("SELECT blocks FROM messages WHERE session_key = 'topic:b' AND role = 'assistant' ORDER BY sort_order DESC LIMIT 1", [], |r| r.get(0))).expect("blocks");
    let blocks: Vec<Value> = serde_json::from_str(&topics_server_db::decode_col(&blocks).expect("readable").unwrap_or_default()).expect("json");
    blocks.iter().rev().find(|b| b["kind"] == "error").and_then(|b| b["text"].as_str()).unwrap_or_default().to_string()
}

/// A turn an outage cut asked the person to send the message again while the sweep was about to do it:
/// the work ran twice. It asks only where nobody will.
/// @covers RESUME-07
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cut_turn_asks_for_the_message_again_only_when_nobody_sends_it() {
    let person = "INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES ('u0', 'topic:b', 'user', 'go', 0, 'x', 0)";
    let machine = r#"INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order) VALUES ('u0', 'topic:b', 'user', 'done', '[{"kind":"process-exit","wake":true}]', 0, 'x', 0)"#;
    let outage = || ProviderEvent::Done(json!({ "turnEnd": { "end": "error", "cause": "api-unavailable", "detail": "API 503" } }));
    let limit = || ProviderEvent::Error("API 429: rate limit, every retry was spent".into());
    for (name, row, event, resumes) in [
        ("cut-of-a-person", person, outage(), true),
        ("cut-of-a-machine", machine, outage(), false),
        ("cut-by-the-limit", person, limit(), true),
    ] {
        let (app, _fake) = with_fake(name).await;
        crate::wire::chat::start(&app);
        sql(&app, row.into()).await;
        let mut turn = silent_turn(&app, 600_000, 600_000);
        turn.on_event(ProviderEvent::TextDelta("Half an answer.".into()));
        turn.on_event(event);
        let said = last_error(&app);
        assert!(said.starts_with("Turno interrotto"), "{name}: {said}");
        assert_eq!((said.contains("Riprende da solo"), said.contains("nuovo messaggio")), (resumes, !resumes), "{name}: {said}");
    }
}

/// An answer cut short, and one the model refused, said nothing: an empty bubble, or half a text with no word on why.
/// @covers RESUME-07
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_cut_short_or_refused_says_why_and_what_to_do() {
    for (name, end, text, why, what) in [
        ("cut-short", json!({ "end": "max_tokens" }), "Half an answer.", "Risposta tagliata", "un pezzo alla volta"),
        ("cut-before-a-word", json!({ "end": "max_tokens" }), "", "Risposta tagliata", "in più pezzi"),
        ("refused", json!({ "end": "refusal", "detail": "not this" }), "", "rifiutata dal modello: not this", "riformulalo"),
    ] {
        let (app, _fake) = with_fake(name).await;
        crate::wire::chat::start(&app);
        let mut turn = silent_turn(&app, 600_000, 600_000);
        if !text.is_empty() {
            turn.on_event(ProviderEvent::TextDelta(text.into()));
        }
        turn.on_event(ProviderEvent::Done(json!({ "turnEnd": end })));
        let said = last_error(&app);
        assert!(said.contains(why) && said.contains(what), "{name}: {said}");
    }
}

/// After «too many requests» the message went out again at every pass, into the same wall.
/// @covers RESUME-07
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_the_limit_cut_goes_out_again_only_when_an_account_is_free() {
    use topics_server_native_agent::access::{Access, AccessPorts, Env};
    use topics_server_native_agent::host::access::{Files, Holds, Models, Security};

    let app = server("limit-still-full").await;
    let fake = Arc::new(Fake::default());
    fake.named.set("claude-code").expect("named once");
    only_provider(&app, fake);
    let limited = Arc::new(AtomicBool::new(true));
    let says = limited.clone();
    let accounts = move || {
        let limited = says.load(Ordering::SeqCst);
        async move { axum::Json(json!({ "profiles": [{ "limited": limited }] })) }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("port");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    tokio::spawn(async move { axum::serve(listener, axum::Router::new().route("/api/profiles", axum::routing::get(accounts))).await });
    let home = app.ctx.home.to_string_lossy().into_owned();
    let lookup = move |name: &str| match name {
        "HOME" => Some(home.clone()),
        "ANTHROPIC_BASE_URL" | "TOPICS_SWITCHBOARD_URL" => Some(url.clone()),
        _ => None,
    };
    let ports = AccessPorts { files: Arc::new(Files), security: Arc::new(Security), holds: Arc::new(Holds::over(Box::new(|| None))), models: Arc::new(Models) };
    app.services.swap(Arc::new(Access::new(Env::new(lookup, false), ports)));

    let at = topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 5 * 60_000);
    let notice = topics_server_shared::server::cancelled_notice::RATE_LIMIT_NOTICE.trim_start_matches("⚠️ ");
    sql(&app, format!("INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES ('u0', 'topic:b', 'user', 'go', 0, '{at}', 0);")).await;
    sql(&app, format!(r#"INSERT INTO messages (id, session_key, role, content, blocks, parent_id, partial, timestamp, sort_order) VALUES ('a0', 'topic:b', 'assistant', 'half', '[{{"kind":"error","text":"{}"}}]', 'u0', 0, '{at}', 1);"#, notice.replace('\'', "''"))).await;

    let sent_again = || {
        let blocks = app.ctx.db.read_blocking(|db| db.query_row("SELECT blocks FROM messages WHERE id = 'a0'", [], |r| r.get(0))).expect("blocks");
        topics_server_db::decode_col(&blocks).expect("readable").unwrap_or_default().contains("ripreso")
    };
    let resume = crate::wire::chat::resume::Resume::new(app.clone(), tokio::runtime::Handle::current());
    for (full, expected) in [(true, false), (false, true)] {
        limited.store(full, Ordering::SeqCst);
        let resume = resume.clone();
        // The pass waits for the turn it opened: this one never ends, its trace is written before.
        std::thread::spawn(move || resume.pass(None));
        for _ in 0..if full { 60 } else { 400 } {
            if sent_again() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(sent_again(), expected, "every account full: {full}");
    }
}
