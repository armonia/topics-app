//! Opening a long chat (PERF-02): the page of history the client asks for first, on
//! a chat of 1,300 messages and 3 MB of steps, against the same reads made by hand.
//!
//! The reference is taken in the same run, on the same database and with the same
//! build, so a slow machine slows both sides and the ratio stays.

mod support;

use std::io::Read;
use std::time::Instant;

use serde_json::{json, Value};
use support::Server;
use topics_server_core::rusqlite::{params, Connection};

const KEY: &str = "topic:longchat";
const MESSAGES: usize = 1_300;
const STEP_BYTES: usize = 3_000_000;
/// The first page of the client (`HISTORY_FIRST_PAGE`).
const PAGE: usize = 40;
const SAMPLES: usize = 31;
/// What the page costs against the reads by hand, as measured when it was cured.
const MEASURED_RATIO: f64 = 2.4;

fn seed(db: &mut Connection) {
    let step = "the server reads a row of the page and the chat turns ".repeat(STEP_BYTES / (MESSAGES / 2) / 54 + 1);
    let write = db.transaction().unwrap();
    write
        .execute(
            "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, provider) VALUES ('longchat', 'Long', 'longchat', ?1, ?2, ?2, 'claude')",
            params![KEY, "2026-12-01T00:00:00.000Z"],
        )
        .unwrap();
    for n in 0..MESSAGES {
        let person = n % 2 == 0;
        let content = format!("message {n} {}", "of a long chat ".repeat(if person { 10 } else { 40 }));
        let blocks = (!person).then(|| {
            let call = json!({ "id": format!("t{n}"), "name": "Bash", "args": { "command": "ls" }, "status": "success", "result": step });
            json!([{ "kind": "text", "text": content }, { "kind": "tool", "toolCall": call }]).to_string()
        });
        write
            .execute(
                "INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order, parent_id, branch_index) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, ?8, 0)",
                params![
                    format!("m{n}"),
                    KEY,
                    if person { "user" } else { "assistant" },
                    content,
                    blocks,
                    "2026-12-01T00:00:00.000Z",
                    n as i64,
                    n.checked_sub(1).map(|p| format!("m{p}"))
                ],
            )
            .unwrap();
    }
    write.commit().unwrap();
}

/// The reads the page is made of, on one warm connection: the shape of the thread,
/// the two looks at what the person wrote, and the bodies of the page.
fn by_hand(db: &Connection) -> usize {
    let ids = |sql: &str| -> Vec<String> {
        db.prepare_cached(sql).unwrap().query_map([KEY], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
    };
    let thread = ids("SELECT id, parent_id, branch_index, partial, role FROM messages WHERE session_key = ? ORDER BY sort_order ASC");
    ids("SELECT id FROM messages WHERE session_key = ? AND role = 'user' AND substr(content, 1, 40) = 'x'");
    ids("SELECT id FROM messages WHERE session_key = ? AND role = 'user' AND blocks LIKE '%\"kind\":\"x\"%'");
    let mut bytes = 0;
    for id in &thread[thread.len() - PAGE..] {
        let blocks: Option<String> = db.prepare_cached("SELECT blocks FROM messages WHERE id = ?").unwrap().query_row([id], |r| r.get(0)).unwrap();
        bytes += blocks.map_or(0, |b| serde_json::from_str::<Value>(&b).unwrap().to_string().len());
    }
    bytes
}

fn ms(work: impl FnOnce()) -> f64 {
    let from = Instant::now();
    work();
    from.elapsed().as_secs_f64() * 1_000.0
}

fn median(mut samples: Vec<f64>) -> f64 {
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

/// @covers PERF-02
#[test]
fn a_long_chat_opens_at_the_cost_of_its_page() {
    let mut server = Server::new("history-long", false);
    server.start();
    let mut db = Connection::open(server.root.join("data/topics.db")).unwrap();
    seed(&mut db);

    let path = format!("/api/history/{}", KEY.replace(':', "%3A"));
    let ask = || {
        let mut answer = Vec::new();
        server.open("POST", &path, &json!({ "limit": PAGE })).read_to_end(&mut answer).unwrap();
        answer
    };
    let page = server.api("POST", &path, json!({ "limit": PAGE }));
    assert_eq!(page["total"], MESSAGES);
    assert_eq!(page["messages"].as_array().and_then(|m| m.last()).map(|m| &m["id"]), Some(&json!(format!("m{}", MESSAGES - 1))));

    for _ in 0..3 {
        ask();
        by_hand(&db);
    }
    // One of each in turn: a busy moment of the machine falls on both.
    let (mut asked, mut read) = (Vec::new(), Vec::new());
    for _ in 0..SAMPLES {
        asked.push(ms(|| assert!(ask().len() > 10_000)));
        read.push(ms(|| assert!(by_hand(&db) > 10_000)));
    }
    let (asked, read) = (median(asked), median(read));
    let ratio = asked / read;
    println!("history of a long chat: {asked:.1} ms, by hand {read:.1} ms, ratio {ratio:.2}");
    assert!(
        ratio <= 2.0 * MEASURED_RATIO,
        "the first page of a long chat takes {asked:.1} ms, {ratio:.1} times its reads by hand ({read:.1} ms): the measured ratio is {MEASURED_RATIO}, the ceiling twice that"
    );
}
