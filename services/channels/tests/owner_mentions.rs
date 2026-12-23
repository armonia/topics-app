// The owner's Discord mentions for local apps (mentions.rs): which messages count as a mention, when a mention is
// answered, how the list stays bounded, and what the loopback endpoint answers. Synthetic ids and texts only.
use jarvis_channels::mentions::{self, Noted, Seen, KEEP_MS, MAX_ROWS};
use jarvis_channels::store::{self, Db};

const OWNER: &str = "100000000000000005";
const OTHER: &str = "100000000000000009";
const DAY: i64 = 86_400_000;
const NOW: i64 = 1_800_000_000_000;

fn db(name: &str) -> (Db, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("jc-owner-mentions-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    (store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap(), dir)
}

fn msg(id: &str, channel: &str, author: &str, at: i64, text: &str, mentions: &[&str]) -> Seen {
    Seen {
        msg_id: id.into(),
        guild_id: Some("200000000000000001".into()),
        channel_id: channel.into(),
        channel_name: Some("generale".into()),
        author_id: author.into(),
        author_name: "Qualcuno".into(),
        at,
        text: text.into(),
        mention_ids: mentions.iter().map(|m| m.to_string()).collect(),
        ..Default::default()
    }
}

#[test]
fn a_mention_is_the_parsed_list_or_the_written_tag_never_a_role() {
    assert!(mentions::mentions_owner(OWNER, &[OWNER.into()], "ciao"));
    assert!(mentions::mentions_owner(OWNER, &[], &format!("guarda <@{OWNER}> qui")));
    assert!(mentions::mentions_owner(OWNER, &[], &format!("<@!{OWNER}>, confermi?")));
    assert!(!mentions::mentions_owner(OWNER, &[], &format!("<@&{OWNER}> è un ruolo")), "a role mention");
    assert!(!mentions::mentions_owner(OWNER, &[OTHER.into()], &format!("<@{OTHER}> e {OWNER} scritto nudo")));
    assert!(!mentions::mentions_owner("", &["".into()], "<@>"), "no owner configured, nothing matches");
    assert!(mentions::concerns(OWNER, OWNER, &[], "una risposta senza tag"), "the owner's own messages concern the list");
    assert!(!mentions::concerns(OWNER, OTHER, &[], "niente"));
}

#[test]
fn the_excerpt_is_one_line_of_at_most_200_characters() {
    assert_eq!(mentions::excerpt("  riga uno\n\n riga\tdue  "), "riga uno riga due");
    let long = "è".repeat(500);
    let e = mentions::excerpt(&long);
    assert_eq!(e.chars().count(), 200, "cut on characters, not bytes");
}

#[test]
fn a_mention_is_stored_once_even_when_both_bots_see_it() {
    let (db, dir) = db("once");
    let m = msg("300000000000000001", "400", OTHER, NOW - 1000, &format!("<@{OWNER}> guarda"), &[]);
    assert_eq!(mentions::observe(&db, OWNER, &m, NOW), Noted::Mention(true));
    assert_eq!(mentions::observe(&db, OWNER, &m, NOW), Noted::Mention(false));
    assert_eq!(mentions::observe(&db, OWNER, &msg("300000000000000002", "400", OTHER, NOW, "senza tag", &[]), NOW), Noted::Nothing);
    let items = mentions::list(&db, None, false, NOW);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].url, "https://discord.com/channels/200000000000000001/400/300000000000000001");
    assert!(!items[0].answered);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn the_owner_writing_later_in_the_same_channel_answers_only_earlier_mentions_there() {
    let (db, dir) = db("answered");
    let tag = format!("<@{OWNER}>");
    mentions::observe(&db, OWNER, &msg("1", "thread-a", OTHER, NOW - 5000, &tag, &[]), NOW);
    mentions::observe(&db, OWNER, &msg("2", "channel-b", OTHER, NOW - 4000, &tag, &[]), NOW);
    // the owner writes in thread-a: that mention is answered, the one in channel-b is not
    assert_eq!(mentions::observe(&db, OWNER, &msg("3", "thread-a", OWNER, NOW - 3000, "fatto", &[]), NOW), Noted::Answered(1));
    // a mention after the owner's message stays open
    mentions::observe(&db, OWNER, &msg("4", "thread-a", OTHER, NOW - 2000, &tag, &[]), NOW);
    let all = mentions::list(&db, None, false, NOW);
    let answered: Vec<(&str, bool)> = all.iter().map(|i| (i.id.as_str(), i.answered)).collect();
    assert_eq!(answered, [("1", true), ("2", false), ("4", false)], "oldest first");
    assert!(all[0].answered_at.as_deref().is_some_and(|a| a.ends_with('Z')), "answeredAt is ISO in UTC");
    let open: Vec<String> = mentions::list(&db, None, true, NOW).into_iter().map(|i| i.id).collect();
    assert_eq!(open, ["2", "4"]);
    // the owner tagging themselves is not a mention
    assert_eq!(mentions::observe(&db, OWNER, &msg("5", "channel-b", OWNER, NOW - 1000, &tag, &[OWNER]), NOW), Noted::Answered(1));
    assert_eq!(mentions::list(&db, None, false, NOW).len(), 3);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn the_list_drops_rows_past_14_days_and_keeps_at_most_5000() {
    let (db, dir) = db("prune");
    {
        let mut c = db.lock().unwrap();
        let tx = c.transaction().unwrap();
        for i in 0..MAX_ROWS + 3 {
            tx.execute(
                "INSERT INTO owner_mentions (id, channel_id, author_id, author_name, author_bot, at, excerpt) VALUES (?1, 'c', 'a', 'A', 0, ?2, '')",
                (format!("m{i:05}"), NOW - DAY + i),
            )
            .unwrap();
        }
        tx.execute("INSERT INTO owner_mentions (id, channel_id, author_id, author_name, author_bot, at, excerpt) VALUES ('old', 'c', 'a', 'A', 0, ?1, '')", [NOW - KEEP_MS - 1]).unwrap();
        tx.commit().unwrap();
    }
    // a row past 14 days is out of the list even before it is pruned
    assert!(mentions::list(&db, None, false, NOW).iter().all(|i| i.id != "old"));
    // a new mention prunes: the old row, then the three oldest past the ceiling
    mentions::observe(&db, OWNER, &msg("new", "c", OTHER, NOW, &format!("<@{OWNER}>"), &[]), NOW);
    let count: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM owner_mentions", [], |r| r.get(0)).unwrap();
    assert_eq!(count, MAX_ROWS);
    let items = mentions::list(&db, None, false, NOW);
    assert_eq!(items.first().map(|i| i.id.as_str()), Some("m00004"));
    assert_eq!(items.last().map(|i| i.id.as_str()), Some("new"));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn since_takes_milliseconds_or_iso() {
    assert_eq!(mentions::parse_since("1800000000000"), Some(1_800_000_000_000));
    assert_eq!(mentions::parse_since("2027-01-15T08:00:00Z"), Some(1_800_000_000_000));
    assert_eq!(mentions::parse_since("2027-01-15T09:00:00+01:00"), Some(1_800_000_000_000));
    assert_eq!(mentions::parse_since("ieri"), None);
}

#[test]
fn the_endpoint_answers_get_on_loopback_and_nothing_else() {
    let (db, dir) = db("http");
    let tag = format!("<@{OWNER}>");
    mentions::observe(&db, OWNER, &msg("1", "c", OTHER, NOW - 2000, &tag, &[]), NOW);
    mentions::observe(&db, OWNER, &msg("2", "c", OTHER, NOW - 1000, &tag, &[]), NOW);
    let get = |target: &str, host: &str| mentions::respond(&db, &format!("GET {target} HTTP/1.1\r\nHost: {host}\r\n\r\n"), 3362, NOW);
    let (code, body) = get("/api/mentions?since=2027-01-15T07%3A59%3A59.000Z&unanswered=1", "127.0.0.1:3362");
    assert_eq!(code, 200);
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["at"], NOW);
    assert_eq!(v["items"].as_array().unwrap().len(), 1, "since cuts the older one");
    let item = &v["items"][0];
    for key in ["id", "guildId", "channelId", "channelName", "authorId", "authorName", "authorBot", "at", "excerpt", "answered", "answeredAt", "url"] {
        assert!(item.get(key).is_some(), "missing {key}");
    }
    assert_eq!(get("/api/mentions", "localhost:3362").0, 200);
    assert_eq!(get("/api/mentions", "evil.example:3362").0, 403, "a rebound name is refused");
    assert_eq!(get("/api/other", "127.0.0.1:3362").0, 404);
    assert_eq!(get("/api/mentions?since=ieri", "127.0.0.1:3362").0, 400);
    assert_eq!(mentions::respond(&db, "POST /api/mentions HTTP/1.1\r\nHost: 127.0.0.1:3362\r\n\r\n", 3362, NOW).0, 405);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn the_server_listens_on_loopback_and_closes_each_answer() {
    use std::io::{Read, Write};
    let (db, dir) = db("serve");
    let port = mentions::serve(db, 0).unwrap();
    let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(s, "GET /api/mentions?unanswered=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    assert!(out.starts_with("HTTP/1.1 200 OK\r\n"), "{out}");
    assert!(out.ends_with("\"items\":[]}"), "{out}");
    std::fs::remove_dir_all(dir).unwrap();
}
