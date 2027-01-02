//! Whose the files of a loose folder of `media/` are (WORKTREE-25): in doubt they stay.

use super::*;

/// The loose folders of a chat that is archived at the end, and of nobody else.
struct Loose {
    b: Bench,
    closer: Arc<CardCloser>,
}

impl Loose {
    fn new(host: Value) -> Loose {
        let b = Bench::new();
        b.sql(CHATS);
        let closer = b.closer(&Arc::new(b.host(host)));
        Loose { b, closer }
    }

    fn file(&self, path: &str) -> PathBuf {
        self.b.base.join("data/media").join(path)
    }

    /// A turn whose command names `path` in place of `{}`, and during which the file appears.
    fn ran(&self, session: &str, command: &str, path: &str, said: &str) {
        let file = self.file(path);
        turn(&self.b, session, &command.replace("{}", &text(&file)), said, || write(&file, "x"));
        assert_eq!(self.closer.claim_written(session), None);
    }

    /// Archives the chat and comes back once its folders have been judged: the closer takes
    /// one chat at a time, and the folder of the one archived right after is gone.
    fn archived(&self) {
        self.ran("kl", "cp /tmp/x {}", "sentinel/x.png", "");
        self.b.sql("UPDATE topics SET archived = 1 WHERE id IN ('gone', 'last')");
        self.closer.close_chat("gone");
        self.closer.close_chat("last");
        until(|| gone(&self.file("sentinel")));
        assert!(gone(&self.file("sentinel")), "the chat after it was judged");
    }
}

/// @covers WORKTREE-25
///
/// What appears in a folder while a chat looks at it, or runs there something nobody can
/// read, is somebody else's.
#[test]
fn who_only_looks_into_a_folder_is_not_who_wrote_it() {
    let l = Loose::new(json!({}));
    l.ran("kg", "ls -la {}; magick identify {}; ffmpeg -i {}", "looked/a.png", "");
    l.ran("kg", "cd $(dirname {}) && ./check.sh {}", "ran/a.png", "");
    l.ran("kg", "cp /tmp/a.png {}", "mine/a.png", "");
    l.archived();
    assert!(gone(&l.file("mine")));
    assert!(l.file("looked/a.png").exists() && l.file("ran/a.png").exists());
}

/// @covers WORKTREE-25
#[test]
fn a_file_a_person_put_there_or_changed_stays_when_the_chat_goes() {
    let l = Loose::new(json!({}));
    write(&l.file("mine/before.svg"), "a person's");
    std::thread::sleep(Duration::from_millis(50));
    l.ran("kg", "sed -i s/a/b/ {}", "mine/before.svg", "");
    l.ran("kg", "cp /tmp/a.png {}", "mine/a.png", "");
    l.ran("kg", "cp /tmp/b.png {}", "mine/b.png", "");
    write(&l.file("mine/reference.png"), "a person's");
    write(&l.file("mine/b.png"), "retouched by a person");
    std::thread::sleep(Duration::from_millis(50));
    l.ran("kg", "cp /tmp/c.png {}", "mine/c.png", "");
    l.archived();
    assert!(gone(&l.file("mine/a.png")) && gone(&l.file("mine/c.png")));
    for kept in ["mine/reference.png", "mine/b.png", "mine/before.svg"] {
        assert!(l.file(kept).exists(), "{kept}");
    }
}

/// @covers WORKTREE-25
#[test]
fn a_folder_its_own_chat_spoke_of_stays() {
    let l = Loose::new(json!({}));
    l.ran("kg", "cp /tmp/a.mov {}", "demo/cut/a.mov", "The videos are in media/demo.");
    l.ran("kg", "cp /tmp/a.mov {}", "scratch/a.mov", "Done.");
    l.archived();
    assert!(gone(&l.file("scratch")));
    assert!(l.file("demo/cut/a.mov").exists());
}

/// @covers WORKTREE-25
#[test]
fn a_record_with_a_line_nobody_can_read_keeps_the_whole_folder() {
    let l = Loose::new(json!({}));
    l.ran("kg", "cp /tmp/a.png {}", "shared/a.png", "");
    let record = l.file("shared/.topics-owners");
    let good = fs::read_to_string(&record).expect("record");
    // The line of another chat, still open, cut short by a crash.
    write(&record, &format!("{good}chat-evidence/oth\n"));
    l.archived();
    assert!(l.file("shared/a.png").exists());
    write(&record, &good);
    l.closer.close_leftovers();
    until(|| gone(&l.file("shared")));
    assert!(gone(&l.file("shared")), "readable again, it goes");
}

/// @covers WORKTREE-25
#[test]
fn a_first_turn_still_running_holds_the_folder_it_names() {
    let l = Loose::new(json!({ "activeChats": ["ko"] }));
    // Another file of the folder is named: this one is held by the turn, not by a citation.
    for (path, asked, command) in [("asked/a.png", "Start from media/asked/plan.png", "pwd"), ("used/a.png", "go", "open media/used/plan.png")] {
        l.ran("kg", "cp /tmp/a.png {}", path, "");
        // No end yet, and nothing registered: that comes when the turn ends.
        let call = json!({ "name": "bash", "args": { "command": command }, "status": "running", "startedAt": now_ms() });
        rows(&l.b, "ko", asked, "", &json!([{ "kind": "tool", "toolCall": call }]));
        l.archived();
        assert!(l.file(path).exists(), "{path}");
        l.b.sql("UPDATE topics SET archived = 0");
    }
    l.b.sql("UPDATE topics SET archived = 1 WHERE id = 'gone'");
    l.b.closer(&Arc::new(l.b.host(json!({})))).close_leftovers();
    until(|| gone(&l.file("asked")) && gone(&l.file("used")));
    assert!(gone(&l.file("asked")) && gone(&l.file("used")), "the turn is over");
}

/// @covers WORKTREE-25
///
/// A person writes while a turn runs: that row is newer than the answer, which goes on
/// under its own. A call cut by a restart says when somebody noticed, not when it ended.
#[test]
fn a_message_in_the_middle_of_a_turn_does_not_hide_what_the_turn_did() {
    let l = Loose::new(json!({ "activeChats": ["ko"] }));
    l.ran("kg", "cp /tmp/a.png {}", "used/a.png", "");
    let call = |command: &str, more: Value| {
        let mut call = json!({ "name": "bash", "args": { "command": command } });
        call.as_object_mut().expect("call").extend(more.as_object().expect("object").clone());
        json!({ "kind": "tool", "toolCall": call })
    };
    let wrote = call(&format!("mkdir {}", text(&l.file("used"))), json!({ "status": "success", "startedAt": 5, "endedAt": 7 }));
    let cut = call("sleep 9", json!({ "status": "error", "endedAt": now_ms() + 3_600_000 }));
    rows(&l.b, "ko", "go", "", &json!([wrote, cut]));
    l.b.sql("INSERT INTO messages (session_key, role, content) VALUES ('ko', 'user', 'and make it blue')");
    l.archived();
    assert!(l.file("used/a.png").exists(), "the turn that runs names it");
    assert_eq!(l.closer.claim_written("ko"), None);
    let record = fs::read_to_string(l.file("used/.topics-owners")).expect("record");
    assert!(record.ends_with("chat-evidence/other\t5\t7\n"), "{record}");
}

/// @covers WORKTREE-25
#[test]
fn a_folder_a_person_takes_out_of_the_trash_is_not_taken_twice() {
    let l = Loose::new(json!({}));
    l.ran("kg", "cp /tmp/a.png {}", "mine/a.png", "");
    l.archived();
    fs::rename(l.b.base.join("trash/mine"), l.file("mine")).expect("taken back");
    l.b.sql("UPDATE topics SET archived = 0");
    l.archived();
    assert!(l.file("mine/a.png").exists());
}
