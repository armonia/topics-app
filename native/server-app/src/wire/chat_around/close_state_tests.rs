//! The verdicts on a migrated database with made-up chats, moved by the same
//! calls the server makes (`server/close-state/service.test.ts`).

use axum::body::Body;
use axum::http::{Method, Request};
use tower::ServiceExt;
use topics_server_chat::close_state::ruling::{Ruling, MAX_ASKS};
use topics_server_chat::close_state::verdict::Phase;
use topics_server_chat::external::finished_session_archive::{reopened_and_not_answered_since, sweep_finished_sessions, FINISHED_IDLE_MS};
use topics_server_core::js::iso_time;
use topics_server_core::Caller;
use topics_server_providers::{Capability, ChatMessage, CompletionOptions, CompletionResult, Handler, Provider, ProviderError, SendOptions, SendOutcome};

use super::*;
use crate::wire::chat_api::test_provider::only_provider;

const DONE: &str = "All delivered. You can close this.";
const END_OF_WORK: &str = r#"[{"kind":"hook-nudge","attempt":1,"hook":"look-back.sh","endOfWork":true}]"#;
const OTHER_HOOK: &str = r#"[{"kind":"hook-nudge","attempt":1,"hook":"how-long.sh"}]"#;

struct World {
    app: Arc<App>,
    states: CloseStates,
    now: i64,
    working: HashSet<String>,
    hook: ClosingHook,
}

impl World {
    fn new(name: &str) -> Self {
        let app = crate::wire::nodes::test_app(&format!("close-{name}"));
        // 2026-12-22T09:00:00Z
        Self { app, states: CloseStates::default(), now: 1_782_118_800_000 + 15_811_200_000, working: HashSet::new(), hook: ClosingHook::None }
    }

    fn run(&self, sql: &str, params: impl topics_server_core::rusqlite::Params) {
        self.app.ctx.db.write_blocking(|db| db.execute(sql, params)).unwrap();
    }

    fn chat(&mut self, id: &str, words: &[(&str, &str)]) {
        let at = iso_time(self.now);
        self.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?1, 'Chat ' || ?1, ?1, 'sk-' || ?1, ?2, ?2)", [id, &at]);
        for (role, content) in words {
            self.say(id, role, content, None, (*role == "assistant").then_some("done"));
        }
    }

    fn say(&mut self, id: &str, role: &str, content: &str, blocks: Option<&str>, ended: Option<&str>) {
        self.now += 1_000;
        self.run(
            "INSERT INTO messages (id, session_key, role, content, blocks, timestamp, end_reason, sort_order) \
             SELECT ?1 || '-' || COUNT(*), 'sk-' || ?1, ?2, ?3, ?4, ?5, ?6, COUNT(*) FROM messages WHERE session_key = 'sk-' || ?1",
            params![id, role, content, blocks, iso_time(self.now), ended],
        );
    }

    /// Written in the app: every send of it carries its key.
    fn typed(&mut self, id: &str, content: &str, blocks: Option<&str>) {
        self.say(id, "user", content, blocks, None);
        self.run("UPDATE messages SET client_message_id = 'key-' || id WHERE session_key = 'sk-' || ?1 AND role = 'user' AND content = ?2", [id, content]);
    }

    fn card(&self, id: &str, opener: Option<&str>, status: &str) {
        let at = iso_time(self.now);
        self.run(
            "INSERT INTO tasks (id, project_id, text, status, origin_topic_id, created_at, updated_at) VALUES (?1, 'p', 'Card ' || ?1, ?2, ?3, ?4, ?4)",
            params![id, status, opener, at],
        );
    }

    /// One pass; the frames it would send.
    fn pass(&mut self) -> Vec<Value> {
        let (working, hook, now, states) = (&self.working, self.hook, self.now, &mut self.states);
        let phrases = DEFAULT_CLOSE_PHRASES.map(String::from);
        self.app
            .ctx
            .db
            .read_blocking(|db| {
                let pass =
                    Pass { now, phrases: &phrases, external: external_waits(db, now), working: &|t| working.contains(&t.id), asking: &|_| None, hook: &|_| hook };
                states.refresh(db, pass, FrameWatch::default().take())
            })
            .unwrap()
    }

    fn of(&mut self, id: &str) -> Value {
        self.pass();
        json!(self.states.published(id))
    }

    fn declare(&mut self, id: &str, body: Value) -> Result<(), CloseRefused> {
        let now = self.now;
        self.app
            .ctx
            .db
            .write_blocking(|db| Ok(parse_declaration(db, &body, now, &|at| parse_date(at, "UTC")).and_then(|d| store_declaration(db, id, &d))))
            .unwrap()
    }

    fn rule(&self, ask: &Unruled, ruling: impl Into<Option<Ruling>>) {
        let ruling = ruling.into();
        self.app.ctx.db.write_blocking(|db| ask.store(db, ruling)).unwrap();
    }

    /// What the automatic archive takes once the chats have been quiet long enough.
    fn swept(&mut self) -> Vec<String> {
        self.now += FINISHED_IDLE_MS + 60_000;
        self.pass();
        let (archivable, now) = (self.states.archivable(), self.now);
        self.app.ctx.db.read_blocking(|db| sweep_finished_sessions(db, &["x".into()], &archivable, now, &|_| false, &|_| false, &|_| Ok(()), &|_| {})).unwrap()
    }
}

fn kinds(state: &Value) -> Vec<&str> {
    state["waits"].as_array().into_iter().flatten().filter_map(|w| w["kind"].as_str()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_declared_pull_request_leaves_when_it_ends_and_the_windows_are_told() {
    let mut w = World::new("pull");
    w.chat("a", &[("user", "Fix it"), ("assistant", "The pull request is open.")]);
    w.declare("a", json!({ "state": "waiting", "reason": "merge", "waits": [{ "kind": "pr", "repo": "acme/w", "number": 12 }] })).unwrap();
    let wait = json!({ "key": "pr:acme/w#12", "kind": "pr", "label": "", "repo": "acme/w", "prNumber": 12 });
    assert_eq!(w.of("a"), json!({ "phase": "waiting", "waits": [wait], "handoff": null }));
    assert_eq!(w.states.named_pull_requests().into_values().collect::<Vec<_>>(), [("acme/w".to_string(), 12)]);
    assert!(w.pass().is_empty(), "a pass that changes nothing tells nobody");
    w.run("INSERT INTO pull_request_ends (repo, pr_number, state, seen_at) VALUES ('ACME/w', 12, 'MERGED', 'x')", []);
    assert_eq!(w.pass(), [json!({ "type": "close-state:updated", "topicId": "a", "state": { "phase": "closable", "waits": [], "handoff": null } })]);
    assert!(!w.states.archivable().contains("a"), "nobody said it can go: the button, not the automatic archive");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_moment_leaves_when_it_passes_and_a_person_never_does() {
    let mut w = World::new("moment");
    w.chat("a", &[("user", "Go"), ("assistant", "Sent.")]);
    let at = w.now + 3_600_000;
    let waits = json!([{ "kind": "time", "at": iso_time(at) }, { "kind": "person", "who": "the client", "note": "approves" }]);
    w.declare("a", json!({ "state": "waiting", "reason": "launch", "waits": waits })).unwrap();
    assert_eq!(kinds(&w.of("a")), ["time", "person"]);
    assert_eq!(w.states.next_moment(), Some(at));
    w.now = at + 1;
    assert_eq!(w.of("a")["waits"][0]["label"], "the client: approves");
    assert_eq!(kinds(&w.of("a")), ["person"]);
}

/// @covers CHAT-CLOSE-02
/// 02/01: a chat that waited for its owner by name kept its row amber after they had answered,
/// one of them for six days: only a new declaration took the wait away.
#[tokio::test(flavor = "multi_thread")]
async fn a_wait_on_the_owner_ends_when_they_write_and_one_on_somebody_else_stays() {
    let mut w = World::new("owner");
    w.run("INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'Sam Rossi', 1, 1)", []);
    w.run("INSERT OR REPLACE INTO installation_owners (person_id, is_default, added_at) VALUES ('me', 1, 1)", []);
    let waits = json!({ "state": "waiting", "reason": "r", "waits": [
        { "kind": "person", "who": "Sam", "note": "look at the page" }, { "kind": "person", "who": "Samuel", "note": "sends the logo" },
    ] });
    // The people it waits for: a row nobody answered yet adds a wait of its own.
    let labels = |state: Value| state["waits"].as_array().into_iter().flatten().filter(|w| w["kind"] == "person").map(|w| w["label"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    let both = ["Sam: look at the page", "Samuel: sends the logo"];
    let wake = |w: &mut World, id: &str| {
        w.say(id, "user", "Build finished: exit 0", Some(r#"[{"kind":"process-exit"}]"#), None);
        w.say(id, "assistant", "Green.", None, Some("done"));
    };
    for (id, marks) in [("new-turn", None), ("open-turn", Some(r#"[{"kind":"steered","into":"m"}]"#)), ("channel", Some(r#"[{"kind":"dispatched-envelope","byPerson":true}]"#))] {
        w.chat(id, &[("user", "Build the page"), ("assistant", "It is online.")]);
        w.declare(id, waits.clone()).unwrap();
        assert_eq!(labels(w.of(id)), both);
        // Neither another agent, nor a wake, nor somebody else of a channel is the owner.
        w.say(id, "user", "<messaggio da=\"Ann\">Any news?</messaggio>", Some(r#"[{"kind":"dispatched-envelope"}]"#), None); // allow-italian: the tag the channels write
        w.say(id, "user", "The build is green.", Some(r#"[{"kind":"steered","byAgent":true}]"#), None);
        w.say(id, "user", "Build finished: exit 0", Some(r#"[{"kind":"process-exit"}]"#), None);
        // Another session that posts to the chat leaves no mark, and no key of the app.
        w.say(id, "user", "From the chat of the site: the page is online.", None, None);
        // The server's own words carry no mark.
        w.say(id, "user", "[Topics] The server restarted in the middle of your previous turn. Go on.", None, None);
        assert_eq!(labels(w.of(id)), both, "{id}");

        w.typed(id, "The clouds are too small", marks);
        w.working.insert(id.into());
        assert_eq!(labels(w.of(id)), both[1..], "{id}: while the agent works on the answer");
        assert!(w.states.unruled().is_empty(), "{id}: nobody is asked before the turn is over");
        w.working.clear();
        w.say(id, "assistant", "Bigger now.", None, Some("done"));
        let state = w.of(id);
        assert_eq!(kinds(&state), ["other", "person"], "{id}: set aside, and still in the list");
        assert_eq!(labels(state), both[1..], "{id}");
        // Still asked, until they write again; then it is another question.
        let asks = w.states.unruled().to_vec();
        assert_eq!(asks.iter().map(|a| a.request.as_str()).collect::<Vec<_>>(), both[..1], "{id}");
        w.rule(&asks[0], Ruling::Asked);
        assert_eq!(labels(w.of(id)), both, "{id}: the judge says it still asks");
        assert!(w.states.unruled().is_empty(), "{id}: and is not asked twice");
        wake(&mut w, id);
        assert_eq!(labels(w.of(id)), both, "{id}: a yes stays");
        assert!(w.states.unruled().is_empty(), "{id}: and no later turn is read");
        w.typed(id, "Later", marks);
        w.say(id, "assistant", "As you like.", None, Some("done"));
        assert_eq!(labels(w.of(id)), both[1..], "{id}: they wrote again");
        let later = w.states.unruled()[0].clone();
        w.rule(&later, Ruling::Answered);
        assert_eq!(kinds(&w.of(id)), ["person"], "{id}: answered, it is gone");
        assert!(w.states.unruled().is_empty(), "{id}: those words were read");
        // «I send it when the check ends», and a wake ends with «the check is red, it waits for your yes».
        for (ruling, want) in [(None, vec!["person"]), (Some(Ruling::Asked), vec!["person", "person"])] {
            wake(&mut w, id);
            assert_eq!(kinds(&w.of(id)), ["person"], "{id}: out of sight while the judge reads the next turn");
            let again = w.states.unruled().to_vec();
            assert_eq!(again.len(), 1, "{id}: a no is read again at the next turn");
            w.rule(&again[0], ruling);
            assert_eq!(kinds(&w.of(id)), want, "{id}");
        }
        // A «no» is about one message of theirs: they ask for a change, and the agent needs their word again.
        w.typed(id, "And the margin?", marks);
        w.say(id, "assistant", "Wider. The page waits for your look again.", None, Some("done"));
        assert_eq!(kinds(&w.of(id)), ["other", "person"], "{id}: another message, another question");
        let margin = w.states.unruled()[0].clone();
        w.rule(&margin, Ruling::Asked);
        assert_eq!(labels(w.of(id)), both, "{id}: asked again, never declared again");
        // The answer about the message before comes late.
        w.rule(&later, Ruling::Answered);
        assert_eq!(labels(w.of(id)), both, "{id}: a late no does not undo the yes");
        // The judge cannot tell: it reads the next turns too, a wake's included. At the last it lights: nobody reads on.
        w.typed(id, "Fine", marks);
        for turn in 1..=MAX_ASKS + 1 {
            wake(&mut w, id);
            assert_eq!(labels(w.of(id)), both[usize::from(turn <= MAX_ASKS)..], "{id}: turn {turn}");
            let asks = w.states.unruled().to_vec();
            assert_eq!(asks.len(), usize::from(turn <= MAX_ASKS), "{id}: turn {turn}");
            for ask in asks {
                w.rule(&ask, None);
                assert!(w.of(id).is_object());
            }
        }
        w.now += 1_000;
        w.declare(id, waits.clone()).unwrap();
        assert_eq!(labels(w.of(id)), both, "{id}: declared again, what was said of the one before does not count");
        // What was asked about the declaration before says nothing of this one.
        w.rule(&margin, Ruling::Answered);
        assert_eq!(labels(w.of(id)), both, "{id}");
    }
}

/// Says of an answer what it still asks: nothing when it waits for Dino, the same when it says so in its own words.
struct Judge(std::sync::atomic::AtomicUsize, AtomicBool, Mutex<Vec<(Option<String>, bool, bool)>>);

#[async_trait::async_trait]
impl Provider for Judge {
    fn name(&self) -> &str {
        "claude-code"
    }
    fn capabilities(&self) -> &[Capability] {
        &[]
    }
    fn connected(&self) -> bool {
        true
    }
    fn start(&self) {}
    async fn send_chat(&self, _: &str, _: &str, _: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
        Ok(SendOutcome::default())
    }
    async fn complete(&self, asked: Vec<ChatMessage>, options: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        let before = self.0.fetch_add(1, Ordering::SeqCst);
        let said = &asked[0].content;
        assert!(said.contains("Sam: says to send the mail"), "{said}");
        // It knows what they wrote, 500 characters of it, and it is one model on every provider of Claude.
        self.2.lock().unwrap().push((options.model, said.contains("Send it") || said.contains("How come?"), said.contains(&"x".repeat(501))));
        let content = match (said.contains("answer of Dino"), said.contains("waits for your yes")) {
            (true, _) => "Sent.\nno",
            (_, true) => "no hurry, the mail still waits for your yes\nYes.",
            _ if self.1.load(Ordering::SeqCst) => "none of them\nyes",
            // Its first call never comes back: the turn that ends next is asked about all the same.
            _ if before < 3 => std::future::pending().await,
            _ => return Ok(CompletionResult { error: Some("out of quota".into()), ..Default::default() }),
        };
        Ok(CompletionResult { content: content.into(), ..Default::default() })
    }
}

/// @covers CHAT-CLOSE-02
/// 02/01: «send it» answered with «do not close it: I wait for Dino» lit the row again, and «the mail still
/// waits for your yes» did not: a phrase tells neither. With no judge the request is neither lost nor lit.
#[tokio::test(flavor = "multi_thread")]
async fn what_is_still_asked_of_the_owner_is_for_the_judge_to_say() {
    let mut w = World::new("judge");
    let judge = Arc::new(Judge(Default::default(), AtomicBool::new(false), Mutex::default()));
    only_provider(&w.app, judge.clone());
    w.run("INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'Sam Rossi', 1, 1)", []);
    w.run("INSERT OR REPLACE INTO installation_owners (person_id, is_default, added_at) VALUES ('me', 1, 1)", []);
    let long = format!("How come? {} the end of a long one", "x".repeat(600));
    for (id, typed, answer) in [
        ("sent", "Send it", "Sent. Do not close it: I wait for the answer of Dino."),
        ("else", "How come?", "Because of the margin. The mail still waits for your yes."),
        ("unheard", long.as_str(), "Because of the margin."),
    ] {
        w.chat(id, &[("user", "Write the mail"), ("assistant", "It is ready.")]);
        w.declare(id, json!({ "state": "waiting", "reason": "r", "waits": [{ "kind": "person", "who": "Sam", "note": "says to send the mail" }] })).unwrap();
        w.typed(id, typed, None);
        w.say(id, "assistant", answer, None, Some("done"));
    }
    // What the windows are told, once the judge was asked `asked` times and its answers are kept.
    let (app, asked_of) = (w.app.clone(), judge.clone());
    let settled = move |asked: usize, want: [&'static str; 3]| {
        let (app, judge) = (app.clone(), asked_of.clone());
        async move {
            let read = || {
                let closing = app.services.get::<Closing>();
                let states = closing.current(None).unwrap();
                ["sent", "else", "unheard"].map(|id| json!(states.published(id))["waits"].as_array().into_iter().flatten().filter(|w| w["label"] == "Sam: says to send the mail").map(|w| w["kind"].as_str().unwrap().to_string()).collect::<String>())
            };
            for _ in 0..3000 {
                // The reading is what makes the first pass.
                if tokio::task::block_in_place(read) == want && judge.0.load(Ordering::SeqCst) >= asked {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_eq!((tokio::task::block_in_place(read), judge.0.load(Ordering::SeqCst)), (want.map(String::from), asked));
        }
    };
    start(&w.app);
    settled(3, ["", "person", "other"]).await;
    // The call failed at the end of that turn: the next one that ends is read too, here the one a wake opened.
    for (role, content, marks, ended) in [("user", "Build finished: exit 0", Some(r#"[{"kind":"process-exit"}]"#), None), ("assistant", "Green.", None, Some("done"))] {
        w.say("unheard", role, content, marks, ended);
    }
    settled(4, ["", "person", "other"]).await;
    // The provider answers again: a chat that really waits says so, with no turn and no restart.
    judge.1.store(true, Ordering::SeqCst);
    settled(5, ["", "person", "person"]).await;
    // The server starts again: what was ruled stands, and nobody is asked twice.
    w.app.services.swap(closing(&w.app));
    start(&w.app);
    settled(5, ["", "person", "person"]).await;
    assert!(judge.2.lock().unwrap().iter().all(|seen| *seen == (Some("claude-haiku-5-5".into()), true, false)), "{:?}", judge.2.lock().unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_declaration_the_records_decide() {
    let mut w = World::new("records");
    w.chat("quiet", &[("user", "Which port?"), ("assistant", "It listens on 3001.")]);
    w.chat("said", &[("user", "x"), ("assistant", DONE)]);
    w.chat("asks", &[("user", "x"), ("assistant", "Two ways.\n\nWhich one?")]);
    w.chat("cut", &[("user", "x"), ("assistant", "Done."), ("user", "And now?")]);
    w.chat("failed", &[("user", "x")]);
    w.say("failed", "assistant", DONE, None, Some("error"));
    w.chat("opened", &[("user", "x"), ("assistant", DONE)]);
    w.card("c1", Some("opened"), "todo");
    w.chat("parked", &[("user", "x"), ("assistant", DONE)]);
    w.card("c2", Some("parked"), "backlog");
    w.chat("new", &[]);
    w.chat("busy", &[("user", "x"), ("assistant", DONE)]);
    w.working.insert("busy".into());
    let phases: Vec<_> = ["quiet", "said", "asks", "cut", "failed", "opened", "parked", "busy"].iter().map(|id| w.of(id)["phase"].as_str().unwrap().to_string()).collect();
    assert_eq!(phases, ["undeclared", "closable", "waiting", "waiting", "waiting", "waiting", "closable", "working"]);
    assert_eq!([kinds(&w.of("asks")), kinds(&w.of("cut")), kinds(&w.of("failed")), kinds(&w.of("opened"))], [["question"], ["answer"], ["unfinished"], ["card"]]);
    assert_eq!(w.of("new"), Value::Null);
    // A chat whose words say "close" but that still waits for a card stays: the archive reads the verdict, not the words.
    assert_eq!(w.swept(), ["said", "parked"]);
}

/// @covers CHAT-CLOSE-02
/// 31/12: a chat had put its last check on a card and declared itself closable. The card held
/// it all the same, and asking why it still waited took the declaration back for good.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_left_to_the_board_holds_nobody_even_after_the_person_writes() {
    let mut w = World::new("handed");
    w.chat("a", &[("user", "Make the video"), ("assistant", "It renders alone.")]);
    w.card("check", Some("a"), "todo");
    assert_eq!(kinds(&w.of("a")), ["card"], "opened and nothing declared: the chat follows it");
    w.now += 1_000;
    w.declare("a", json!({ "state": "closable", "reason": "the check is on its card" })).unwrap();
    // It has no description nor bar, so it still needs the chat: the row can name it.
    let kept = json!([{ "key": "card:check", "kind": "card", "label": "Card check", "taskId": "check" }]);
    assert_eq!(w.of("a"), json!({ "phase": "closable", "waits": [], "handoff": null, "handedCards": ["check"], "keptBy": kept }));
    assert!(!w.states.archivable().contains("a"), "the button, not the automatic archive, while its card goes on");
    w.run("UPDATE tasks SET status = 'backlog'", []);
    w.pass();
    assert!(w.states.archivable().contains("a"), "a parked card never held it");
    w.run("UPDATE tasks SET status = 'todo'", []);
    w.now += 1_000;
    w.say("a", "user", "I still see you waiting", None, None);
    w.say("a", "assistant", "The card follows the video.", None, Some("done"));
    for status in ["todo", "in_progress", "review", "backlog"] {
        w.run("UPDATE tasks SET status = ?1", [status]);
        assert_eq!(w.of("a"), json!({ "phase": "undeclared", "waits": [], "handoff": null, "handedCards": ["check"] }), "{status}");
    }
    // What it opens afterwards, and what it names, it does wait for.
    w.card("later", Some("a"), "todo");
    assert_eq!(w.of("a")["waits"][0]["taskId"], "later");
    w.now += 1_000;
    w.declare("a", json!({ "state": "waiting", "reason": "r", "waits": [{ "kind": "card", "task_id": "check" }] })).unwrap();
    assert_eq!(w.of("a")["waits"].as_array().map(Vec::len), Some(2));
}

/// @covers SUBAGENT-21
/// A question pinned in the turn the parent opened is still the person's: that turn is not silent.
#[tokio::test(flavor = "multi_thread")]
async fn a_turn_that_pins_a_question_for_the_person_is_not_the_parents() {
    let mut w = World::new("pinned-in-turn");
    w.chat("lead", &[("user", "x"), ("assistant", "Sent.")]);
    w.chat("sub", &[]);
    w.run("INSERT INTO subagents (id, parent_session_key, name, cwd, created_at) VALUES ('sub', 'sk-lead', 'Grips', '/x', 'x')", []);
    let for_parent = |w: &World| w.app.ctx.db.read_blocking(|db| topics_server_chat::close_state::reader::answers_parent(db, "sub")).unwrap();
    w.say("sub", "user", "Do the grips.", Some(r#"[{"kind":"agent-message"}]"#), None);
    assert!(for_parent(&w));
    w.now += 1_000;
    let at = iso_time(w.now);
    w.run("INSERT INTO open_questions (id, topic_id, question, status, created_at) VALUES ('q', 'sub', 'Which colour?', 'open', ?1)", [&at]);
    assert!(!for_parent(&w));
    w.say("sub", "user", "And the drop.", Some(r#"[{"kind":"steered","byAgent":true}]"#), None);
    assert!(!for_parent(&w), "a word added to the same turn does not hide it");
    w.say("sub", "user", "Go on.", Some(r#"[{"kind":"agent-message"}]"#), None);
    assert!(for_parent(&w), "told once: the parent's next turn is silent again");
}

/// @covers CHAT-CLOSE-02
/// What a sub-agent asks at the end of a turn its parent opened is the parent's to answer.
#[tokio::test(flavor = "multi_thread")]
async fn a_sub_agent_asks_the_agent_that_wrote_to_it_and_not_the_person() {
    let mut w = World::new("followed");
    w.chat("lead", &[("user", "x"), ("assistant", "Sent.")]);
    w.chat("sub", &[("user", "x")]);
    w.say("sub", "user", "Do the grips.", Some(r#"[{"kind":"agent-message"}]"#), None);
    w.say("sub", "assistant", "Done.\n\nShall I go on with the drop?", None, Some("done"));
    let at = iso_time(w.now);
    assert_eq!(kinds(&w.of("sub")), ["question"], "nobody follows it: it asks the person");
    w.run("INSERT INTO subagents (id, parent_session_key, name, cwd, created_at) VALUES ('sub', 'sk-lead', 'Grips', '/x', ?1)", [&at]);
    assert_eq!(w.of("sub"), json!({ "phase": "undeclared", "waits": [], "handoff": null }));
    // A wake in between goes on with what the agent asked.
    w.say("sub", "user", "Build finished: exit 0", Some(r#"[{"kind":"process-exit"}]"#), None);
    w.say("sub", "assistant", "Green.\n\nShall I go on?", None, Some("done"));
    assert!(kinds(&w.of("sub")).is_empty());
    w.card("c", Some("sub"), "todo");
    assert_eq!(kinds(&w.of("sub")), ["card"]);
    // The person wrote there themselves: the question is theirs again.
    w.say("sub", "user", "And the jump?", None, None);
    w.say("sub", "assistant", "Two ways.\n\nWhich one?", None, Some("done"));
    assert_eq!(kinds(&w.of("sub")), ["card", "question"]);
    w.run("UPDATE topics SET archived = 1 WHERE id = 'lead'", []);
    w.say("sub", "user", "Go on.", Some(r#"[{"kind":"agent-message"}]"#), None);
    w.say("sub", "assistant", "Shall I?", None, Some("done"));
    assert_eq!(kinds(&w.of("sub")), ["card", "question"], "its parent is archived: nobody else answers");
}

/// @covers CHAT-CLOSE-02
/// A sub-agent that waits for «whoever coordinates» and asks nobody anything waits for the chat that runs it.
#[tokio::test(flavor = "multi_thread")]
async fn a_sub_agent_that_declares_a_person_and_asks_nothing_waits_for_its_parent() {
    let mut w = World::new("declared-person");
    w.chat("lead", &[("user", "x"), ("assistant", "Sent.")]);
    w.chat("sub", &[]);
    w.say("sub", "user", "Do the run.", Some(r#"[{"kind":"agent-message"}]"#), None);
    w.say("sub", "assistant", "The branch is ready.", None, Some("done"));
    let person = json!({ "kind": "person", "who": "whoever coordinates", "note": "merge the branch" });
    w.declare("sub", json!({ "state": "waiting", "reason": "r", "waits": [person] })).unwrap();
    assert_eq!(kinds(&w.of("sub")), ["person"], "nobody runs it");
    w.run("INSERT INTO subagents (id, parent_session_key, name, cwd, created_at) VALUES ('sub', 'sk-lead', 'Run', '/x', 'x')", []);
    assert_eq!(w.of("sub"), json!({ "phase": "waiting", "waits": [{ "key": "parent:lead", "kind": "parent", "label": "Chat lead" }], "handoff": null }));
    let kept: String = w.app.ctx.db.read_blocking(|db| db.query_row("SELECT waits_json FROM chat_close_declarations", [], |r| r.get(0))).unwrap();
    assert!(kept.contains("whoever coordinates: merge the branch"), "{kept}");

    w.run("INSERT INTO open_questions (id, topic_id, question, status, created_at) VALUES ('q', 'sub', 'Which run?', 'open', 'x')", []);
    assert_eq!(kinds(&w.of("sub")), ["question", "person"], "it asks the person");
    w.run("UPDATE open_questions SET status = 'answered'", []);
    assert_eq!(kinds(&w.of("sub")), ["parent"]);
    w.run("UPDATE topics SET archived = 1 WHERE id = 'lead'", []);
    assert_eq!(kinds(&w.of("sub")), ["person"], "its parent is archived");
    w.run("UPDATE topics SET archived = 0", []);
    w.say("sub", "user", "And the jump?", None, None);
    w.say("sub", "assistant", "Ready too.", None, Some("done"));
    assert_eq!(kinds(&w.of("sub")), ["person"], "the person wrote there last: it answers them");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_keep_open_sentence_settles_with_what_it_names() {
    let mut w = World::new("text");
    w.card("0b8c1f2a-1111-4222-8333-444455556666", None, "in_progress");
    w.chat("a", &[("user", "x"), ("assistant", "Do not close: waiting for card 0b8c1f2a.")]);
    w.chat("b", &[("user", "x"), ("assistant", "Do not close: waiting for the client's logo.")]);
    assert_eq!((kinds(&w.of("a")), kinds(&w.of("b"))), (vec!["card"], vec!["other"]));
    w.run("UPDATE tasks SET status = 'done'", []);
    assert_eq!((w.of("a")["phase"].clone(), w.of("b")["phase"].clone()), (json!("closable"), json!("waiting")));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_archive_waits_for_the_end_of_work_turn_of_the_install() {
    let mut w = World::new("hook");
    w.hook = ClosingHook::Declared;
    w.chat("a", &[("user", "x"), ("assistant", DONE)]);
    assert_eq!(w.of("a")["followUp"], Value::Null, "the hook has two minutes to answer");
    assert!(w.states.next_moment().is_some());
    w.now += 121_000;
    assert_eq!(w.of("a")["followUp"], "missing");
    w.say("a", "user", "How long did it take?", Some(OTHER_HOOK), None);
    w.say("a", "assistant", DONE, None, Some("done"));
    assert!(w.swept().is_empty(), "another hook's turn does not close the work");
    w.say("a", "user", "Look back.", Some(END_OF_WORK), None);
    w.say("a", "assistant", "Noted.", None, Some("done"));
    w.declare("a", json!({ "state": "closable", "reason": "done" })).unwrap();
    w.say("a", "user", "Look back.", Some(END_OF_WORK), None);
    w.say("a", "assistant", "Noted.", None, Some("done"));
    assert_eq!(w.swept(), ["a"]);
}

/// @covers IDLE-06
/// 30/12: a pass a second read again every message of every chat with a declaration,
/// also of the ones nobody had touched for days.
#[tokio::test(flavor = "multi_thread")]
async fn a_still_chat_is_read_once_and_a_chat_that_moves_at_once() {
    let mut w = World::new("still");
    w.hook = ClosingHook::Declared;
    for id in ["a", "b", "c"] {
        w.chat(id, &[("user", "x"), ("assistant", DONE)]);
        w.declare(id, json!({ "state": "closable", "reason": "done" })).unwrap();
        w.say(id, "user", "Look back.", Some(END_OF_WORK), None);
        w.say(id, "assistant", "Noted.", None, Some("done"));
    }
    assert_eq!(w.of("a")["phase"], "closable");
    let after_one = w.states.reads();
    for _ in 0..20 {
        assert!(w.pass().is_empty());
    }
    assert_eq!(w.states.reads(), after_one, "twenty passes with nothing moved read the chats again");
    w.say("a", "user", "One more thing.", None, None);
    assert_ne!(w.of("a")["phase"], "closable", "the person wrote: seen at the next pass");
    assert_eq!(w.of("b")["phase"], "closable");
    // The tail and the declaration of the chat that moved, and nothing of the others.
    assert!(w.states.reads() - after_one <= 3, "{} readings for one chat", w.states.reads() - after_one);
}

/// The last write of a turn can come after its end, and no frame says so (`write_when_free`).
///
/// @covers CHAT-CLOSE-05
#[tokio::test(flavor = "multi_thread")]
async fn a_row_read_half_written_is_read_again_until_it_says_how_it_ended() {
    for (ended, cut) in [("done", false), ("stopped", true), ("error", true), ("cut-by-restart", true)] {
        let mut w = World::new(&format!("half-{ended}"));
        w.chat("a", &[("user", "Count"), ("assistant", "One, two")]);
        w.run("UPDATE messages SET partial = 1, end_reason = NULL WHERE id = 'a-1'", []);
        w.working.insert("a".into());
        assert_eq!(w.of("a")["phase"], "working");
        w.working.clear();
        w.now += 1_000;
        assert_eq!(kinds(&w.of("a")), ["unfinished"], "half written and nobody at work");
        let again = w.states.next_moment().expect("it is read again by itself");
        assert!(again - w.now <= 5_000, "{}", again - w.now);

        w.run("UPDATE messages SET partial = 0, end_reason = ?1 WHERE id = 'a-1'", [ended]);
        w.now = again;
        let told = w.pass();
        let state = json!(w.states.published("a"));
        assert_eq!(kinds(&state), if cut { vec!["unfinished"] } else { vec![] }, "{ended}: {state}");
        assert_eq!(told.len(), usize::from(!cut), "{ended}: the windows hear of a correction alone");
        // Settled: nothing more to look at, and a turn cut for real keeps its mark.
        assert_eq!(w.states.next_moment(), None, "{ended}");
        assert!(w.pass().is_empty(), "{ended}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn what_a_chat_waits_for_goes_to_the_other_one_and_comes_back() {
    let mut w = World::new("handoff");
    w.chat("a", &[("user", "x"), ("assistant", "Opened.")]);
    w.chat("b", &[("user", "x"), ("assistant", "Opened.")]);
    w.card("c1", Some("a"), "todo");
    let both = json!({ "state": "waiting", "reason": "r", "waits": [{ "kind": "card", "task_id": "c1" }, { "kind": "pr", "repo": "acme/w", "number": 3 }] });
    w.declare("a", both.clone()).unwrap();
    w.declare("b", both).unwrap();
    assert_eq!(w.of("a")["handoff"], json!({ "topicId": "b", "name": "Chat b" }));

    let closing = w.app.services.get::<Closing>();
    let read = |sql: &'static str| w.app.ctx.db.read_blocking(|db| db.query_row(sql, [], |r| r.get::<_, String>(0))).unwrap();
    assert_eq!(closing.hand_off("a", "a").unwrap_err(), CloseRefused::Stale("that chat does not follow what this one waits for any more".into()));
    let id = closing.hand_off("a", "b").unwrap();
    assert_eq!(read("SELECT origin_topic_id FROM tasks WHERE id = 'c1'"), "b");
    assert_eq!(read("SELECT session_key || ' ' || state FROM pr_waits"), "sk-b open");
    assert_eq!(closing.undo_hand_off("a", &id).unwrap(), json!({ "restored": 1, "missed": 0 }));
    assert_eq!(read("SELECT origin_topic_id FROM tasks WHERE id = 'c1'"), "a");
    assert_eq!(read("SELECT session_key || ' ' || state FROM pr_waits"), "sk-b cancelled");
    assert_eq!(closing.undo_hand_off("a", &id).unwrap(), json!({ "restored": 0, "missed": 0 }));
}

/// A frame of the server moves the verdict with nobody asking for it.
#[tokio::test(flavor = "multi_thread")]
async fn a_frame_asks_for_a_pass() {
    let mut w = World::new("frame");
    w.chat("a", &[("user", "x"), ("assistant", DONE)]);
    super::start(&w.app);
    let closing = w.app.services.get::<Closing>();
    closing.all().unwrap();
    let phase = || lock(&closing.states).published("a").map(|s| s.phase);
    assert_eq!(phase(), Some(Phase::Closable));
    w.say("a", "user", "One more thing", None, None);
    let hub = w.app.services.get::<topics_server_hub::local::LocalHub>();
    hub.broadcast_to_all(json!({ "type": "message:new", "topicId": "a" }));
    for _ in 0..200 {
        if phase() == Some(Phase::Waiting) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the verdict never moved: {:?}", phase());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_routes_answer_as_bun() {
    let mut w = World::new("routes");
    w.chat("a", &[("user", "x"), ("assistant", "Opened.")]);
    let router = w.app.router().with_state(w.app.ctx.clone());
    let call = |method: Method, path: &str, body: Value| {
        let mut request = Request::builder().method(method).uri(path).body(Body::from(body.to_string())).unwrap();
        request.extensions_mut().insert(Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false));
        let router = router.clone();
        async move {
            let response = router.oneshot(request).await.unwrap();
            let status = response.status().as_u16();
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
            (status, serde_json::from_slice::<Value>(&bytes).unwrap_or_default())
        }
    };
    assert_eq!(call(Method::GET, "/api/close-states", json!({})).await, (200, json!({ "states": { "a": { "phase": "undeclared", "waits": [], "handoff": null } } })));
    let path = "/api/sessions/sk-a/close-state";
    assert_eq!(call(Method::PUT, path, json!({ "state": "waiting" })).await, (400, json!({ "error": "'waiting' needs 'waits': say what the chat waits for", "code": "invalid" })));
    assert_eq!(call(Method::PUT, path, json!({ "state": "closable" })).await.1["state"]["phase"], "closable");
    assert_eq!(call(Method::PUT, "/api/sessions/none/close-state", json!({ "state": "closable" })).await, (404, json!({ "error": "no open chat for this id", "code": "not_found" })));
    assert_eq!(call(Method::POST, "/api/topics/a/close-handoff", json!({})).await, (400, json!({ "error": "toTopicId required", "code": "invalid" })));
    assert_eq!(call(Method::DELETE, "/api/topics/a/close-handoff/none", json!({})).await, (404, json!({ "error": "no such hand-over", "code": "not_found" })));
}

/// The real case of 31/12: the chat had declared a wait on the card it planned.
#[tokio::test(flavor = "multi_thread")]
async fn a_declared_wait_on_a_card_that_carries_its_own_work_does_not_hold_the_chat() {
    let mut w = World::new("declared-carried");
    w.card("0b8c1f2a-0000-4222-8333-000000000001", None, "todo");
    w.card("0b8c1f2b-0000-4222-8333-000000000002", None, "todo");
    w.run("UPDATE tasks SET description = 'Measure it', bar = 'The number is on the card' WHERE id LIKE '0b8c1f2a%'", []);
    let carried = json!({ "kind": "card", "task_id": "0b8c1f2a" });
    let bare = json!({ "kind": "card", "task_id": "0b8c1f2b" });
    let person = json!({ "kind": "person", "who": "the client" });
    for (id, waits) in [("alone", json!([carried])), ("both", json!([carried, person])), ("bare", json!([bare]))] {
        w.chat(id, &[("user", "x"), ("assistant", "Delivered, the measure is on its card.")]);
        w.declare(id, json!({ "state": "waiting", "reason": "measure", "waits": waits })).unwrap();
    }
    assert_eq!(w.of("alone"), json!({ "phase": "closable", "waits": [], "handoff": null }));
    assert_eq!((kinds(&w.of("both")), kinds(&w.of("bare"))), (vec!["person"], vec!["card"]));
    assert_eq!(w.swept(), ["alone"]);
}

/// The card is opened before the declaration (left to the board) or after it: one that
/// carries its own work holds the chat neither way.
///
/// @covers CHAT-CLOSE-02, TOPIC-DONE-01
#[tokio::test(flavor = "multi_thread")]
async fn a_card_that_carries_its_own_work_does_not_hold_the_chat_that_opened_it() {
    for before in [true, false] {
        let mut w = World::new(if before { "carries-before" } else { "carries-after" });
        for (id, status) in [("queued", "todo"), ("working", "in_progress"), ("delivered", "review"), ("nobar", "todo"), ("failed", "todo")] {
            w.chat(id, &[("user", "Do it"), ("assistant", "Delivered.")]);
            let open = |w: &World| {
                w.card(&format!("c-{id}"), Some(id), status);
                w.run("UPDATE tasks SET description = 'Measure it', bar = 'The number is on the card' WHERE origin_topic_id = ?", [id]);
            };
            if before {
                open(&w);
            }
            w.declare(id, json!({ "state": "closable", "reason": "delivered" })).unwrap();
            if !before {
                w.now += 1_000;
                open(&w);
            }
        }
        // Planned for a date, as in the real case.
        w.run("UPDATE tasks SET scheduled_at = '2027-01-05T09:00:00Z', scheduled_by = 'assistant' WHERE id = 'c-queued'", []);
        w.run("UPDATE tasks SET bar = ' ' WHERE id = 'c-nobar'", []);
        w.run("UPDATE tasks SET dispatch_state = 'failed' WHERE id = 'c-failed'", []);
        let card = |w: &World| {
            let sql = "SELECT origin_topic_id || status || description || bar || scheduled_at || updated_at FROM tasks WHERE id = 'c-queued'";
            w.app.ctx.db.read_blocking(|db| db.query_row(sql, [], |r| r.get::<_, String>(0))).unwrap()
        };
        let kept = card(&w);
        assert_eq!(w.of("queued")["phase"], "closable");
        assert!(kinds(&w.of("queued")).is_empty());
        // A bare card opened after the declaration is named; one left to the board is not.
        let bare = if before { vec![] } else { vec!["card"] };
        assert_eq!((kinds(&w.of("nobar")), kinds(&w.of("failed"))), (bare.clone(), bare), "before: {before}");
        // Left to the board, it is no wait; it is still said why the chat stays.
        let named = if before { json!("c-nobar") } else { Value::Null };
        assert_eq!(w.of("nobar")["keptBy"][0]["taskId"], named, "before: {before}");
        assert_eq!(w.of("queued")["keptBy"], Value::Null);
        let mut swept = w.swept();
        swept.sort();
        assert_eq!(swept, ["delivered", "queued", "working"], "before: {before}");
        assert_eq!(card(&w), kept, "the card is untouched and still names its chat");
    }
}

/// @covers CHAT-CLOSE-02, TOPIC-DONE-01
#[tokio::test(flavor = "multi_thread")]
async fn a_question_an_agent_at_work_and_work_in_the_chat_keep_it_open() {
    let mut w = World::new("keeps-open");
    for id in ["asks", "busy", "own"] {
        w.chat(id, &[("user", "Do it"), ("assistant", "Delivered.")]);
        w.card(&format!("c-{id}"), Some(id), "todo");
        w.declare(id, json!({ "state": "closable", "reason": "delivered" })).unwrap();
    }
    w.run("UPDATE tasks SET description = 'Measure it', bar = 'The number is on the card'", []);
    w.run("INSERT INTO open_questions (id, topic_id, question, status, created_at) VALUES ('q', 'asks', 'Which account?', 'open', 'x')", []);
    w.run("UPDATE tasks SET assigned_topic_id = 'own', status = 'in_progress' WHERE id = 'c-own'", []);
    w.working.insert("busy".into());
    assert_eq!(w.of("asks")["waits"][0]["label"], "Which account?");
    assert_eq!(w.of("busy")["phase"], "working");
    assert!(w.swept().is_empty());
    w.working.clear();
    assert_eq!(w.swept(), ["busy"], "archived once its agent is done");
}

/// @covers TOPIC-DONE-01
#[tokio::test(flavor = "multi_thread")]
async fn a_chat_on_screen_is_not_archived_under_the_persons_eyes() {
    let mut w = World::new("on-screen");
    w.chat("a", &[("user", "x"), ("assistant", DONE)]);
    w.now += FINISHED_IDLE_MS + 60_000;
    w.pass();
    let (archivable, now) = (w.states.archivable(), w.now);
    let sweep = |watched: bool| {
        w.app.ctx.db.read_blocking(|db| sweep_finished_sessions(db, &["x".into()], &archivable, now, &|_| false, &|_| watched, &|_| Ok(()), &|_| {})).unwrap()
    };
    assert!(sweep(true).is_empty());
    assert_eq!(sweep(false), ["a"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_a_person_brought_back_waits_for_a_newer_reply() {
    let mut w = World::new("reopened");
    w.chat("a", &[("user", "x"), ("assistant", DONE)]);
    assert_eq!(w.swept(), ["a"]);
    let reopened = |w: &World| w.app.ctx.db.read_blocking(reopened_and_not_answered_since).unwrap();
    assert!(reopened(&w).is_empty());
    w.run("INSERT INTO topic_reopens (topic_id, reopened_at) VALUES ('a', ?)", [iso_time(w.now)]);
    assert!(reopened(&w).contains("sk-a"), "opened only to be read: it stays");
    w.now += 60_000;
    w.say("a", "assistant", DONE, None, Some("done"));
    assert!(reopened(&w).is_empty(), "answered since: the sweep may take it again");
}
