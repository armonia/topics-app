//! What happens to a node child's run: a silent or forgetful node, a follow-up,
//! and the ends that arrive for a run that was replaced.

use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_node_silent_for_seven_minutes_and_then_back_delivers_the_whole_turn_once() {
    let w = world("silent").await;
    let pc = w.pair("pc-silent", 2).await;
    let id = w.child().await;
    let said = |id: &str, kind: &str, text: &str, at: &str| json!({ "id": id, "author": "agent:x", "kind": kind, "content": text, "createdAt": at });
    lock(&pc).comments = vec![said("a", "comment", "first half", "2026-01-01T00:00:00.000Z")];
    let first = w.ask(Verb::Read, &id, &[], Value::Null).await;
    assert_eq!(first.body["events"], json!([{ "type": "assistant", "text": "first half" }]));

    let url: String = w.app.ctx.db.read(|c| c.query_row("SELECT base_url FROM machines WHERE id = 'pc-silent'", [], |r| r.get(0))).await.expect("url");
    let at = |url: String| w.app.ctx.db.write(move |c| c.execute("UPDATE machines SET base_url = ?1 WHERE id = 'pc-silent'", [url]));
    at("http://127.0.0.1:9".into()).await.expect("gone");
    w.look().await;
    // Seven minutes later, as the row records it.
    w.app.ctx.db.write(|c| c.execute("UPDATE subagents SET remote_silent_since = remote_silent_since - 420000", [])).await.expect("aged");
    w.look().await;
    assert_eq!(w.row(&id).await.state, "running");
    let since = [("since", first.body["nextOffset"].to_string())];
    let waiting = w.ask(Verb::Read, &id, &since, Value::Null).await;
    assert_eq!((waiting.status, waiting.body["events"].clone()), (200, json!([])));
    assert!(waiting.body["waiting"].as_str().is_some_and(|w| w.contains("waiting for the node pc-silent: silent for 7 min")), "{}", waiting.body);
    let listed = w.ask(Verb::List, "", &[], Value::Null).await;
    assert!(listed.body["agents"][0]["waiting"].as_str().is_some_and(|w| w.starts_with("waiting for the node")), "{}", listed.body);

    at(url).await.expect("back");
    {
        let mut pc = lock(&pc);
        pc.status = "review";
        pc.comments.push(said("b", "delivery", "second half", "2026-01-01T00:00:01.000Z"));
        pc.bundle = None;
    }
    // The branch comes back as it was sent.
    let sent = lock(&pc).runs[0].clone();
    lock(&pc).bundle = Some(decoded(&sent));
    lock(&pc).delivery_branch = sent["baseBranch"].as_str().map(str::to_string);
    w.look().await;
    w.look().await;
    w.ask(Verb::Read, &id, &[], Value::Null).await;
    let row = w.row(&id).await;
    assert_eq!((row.state.as_str(), row.turns_reported), ("retired", 1));
    let owed: String = w.app.ctx.db.read(|c| c.query_row("SELECT COALESCE(pending_results, (SELECT blocks FROM messages WHERE session_key = 'topic:parent')) FROM subagents", [], |r| r.get(0))).await.expect("owed");
    assert!(owed.contains("first half") && owed.contains("second half"), "{owed}");
    assert_eq!(lock(&pc).cancelled, ["run-1"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_node_that_does_not_know_the_run_fails_the_child_at_once() {
    let w = world("forgot").await;
    let pc = w.pair("pc-forgot", 2).await;
    let id = w.child().await;
    lock(&pc).forgot = true;
    w.look().await;
    assert_eq!(w.row(&id).await.state, "lost");
    let owed: String = w.app.ctx.db.read(|c| c.query_row("SELECT COALESCE(pending_results, (SELECT blocks FROM messages WHERE session_key = 'topic:parent')) FROM subagents", [], |r| r.get(0))).await.expect("owed");
    assert!(owed.contains("no longer has run run-1"), "{owed}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_to_a_node_child_that_is_over_starts_its_next_run() {
    for ending in ["finished", "lost"] {
        let w = world(&format!("follow-{ending}")).await;
        let pc = w.pair("pc-follow", 2).await;
        let id = w.child().await;
        if ending == "finished" {
            w.work_on_the_node(&pc, "delivered-first");
            lock(&pc).usage = json!({ "tokens": 100, "cacheReadTokens": 0, "costCents": 10 });
        } else {
            lock(&pc).forgot = true;
        }
        w.look().await;
        assert_ne!(w.row(&id).await.state, "running", "{ending}");
        {
            let mut pc = lock(&pc);
            // A lost child's run stays unknown to the node while the follow-up reads it.
            (pc.status, pc.bundle, pc.comments, pc.usage) = ("in_progress", None, Vec::new(), Value::Null);
        }

        let sent = w.ask(Verb::Send, &id, &[], json!({ "input": "now add a test" })).await;
        assert_eq!((sent.status, sent.body["resumed"].clone()), (200, json!(true)), "{ending}: {}", sent.body);
        lock(&pc).forgot = false;
        let run = lock(&pc).runs[1].clone();
        let text = run["text"].as_str().expect("text");
        assert!(text.contains("refactor a.txt") && text.contains("now add a test"), "{text}");
        assert_eq!(run["originTaskId"].as_str(), Some(id.as_str()));
        let row = w.row(&id).await;
        assert_eq!((row.state.as_str(), row.remote_run_id.as_deref()), ("running", Some("run-2")));
        // Still at work: no second message into it.
        assert_eq!(w.ask(Verb::Send, &id, &[], json!({ "input": "and another" })).await.status, 409);

        w.work_on_the_node(&pc, "delivered-second");
        {
            let mut pc = lock(&pc);
            pc.usage = json!({ "tokens": 40, "cacheReadTokens": 0, "costCents": 4 });
            pc.comments = vec![json!({ "id": "d2", "author": "agent:x", "kind": "delivery", "content": "done twice", "createdAt": "2026-01-02T00:00:00.000Z" })];
        }
        w.look().await;
        let row = w.row(&id).await;
        assert_eq!((row.state.as_str(), row.turns_reported), ("retired", 2), "{ending}");
        // Usage is per run: the second run is not swallowed by the first one.
        assert_eq!(w.count("SELECT SUM(tokens) FROM subagent_remote_spend").await, if ending == "finished" { 140 } else { 40 });
    }
}

/// The answer in the parent's chat, or still owed to it.
async fn told(w: &World) -> String {
    let sql = "SELECT COALESCE((SELECT GROUP_CONCAT(pending_results) FROM subagents), '') || COALESCE((SELECT GROUP_CONCAT(blocks) FROM messages WHERE session_key = 'topic:parent'), '')";
    w.app.ctx.db.read(move |c| c.query_row(sql, [], |r| r.get(0))).await.expect("told")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_close_of_a_run_replaced_meanwhile_leaves_the_new_run_alone() {
    let w = world("stale").await;
    let pc = w.pair("pc-stale", 2).await;
    let id = w.child().await;
    w.work_on_the_node(&pc, "delivered-first");
    let gate = Gate::default();
    lock(&pc).bundle_gate = Some(gate.clone());
    let old = look(&w.app.services.get::<Children>().0).await;
    gate.arrived.notified().await;

    assert_eq!(w.ask(Verb::Stop, &id, &[], json!({})).await.status, 200);
    lock(&pc).status = "in_progress";
    let sent = w.ask(Verb::Send, &id, &[], json!({ "input": "do it again" })).await;
    assert_eq!(sent.status, 200, "{}", sent.body);
    gate.release.notify_one();
    for settled in old {
        settled.await.expect("settle");
    }
    let row = w.row(&id).await;
    assert_eq!((row.state.as_str(), row.remote_run_id.as_deref(), row.turns_reported), ("running", Some("run-2"), 0));
    assert!(!told(&w).await.contains("the table"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stopped_child_is_not_reported_failed_while_the_node_is_being_told() {
    let w = world("stop-check").await;
    let pc = w.pair("pc-stop-check", 2).await;
    let id = w.child().await;
    let gate = Gate::default();
    lock(&pc).cancel_gate = Some(gate.clone());
    tokio::join!(w.ask(Verb::Stop, &id, &[], json!({})), async {
        gate.arrived.notified().await;
        lock(&pc).forgot = true;
        w.look().await;
        gate.release.notify_one();
    });
    assert_eq!(w.row(&id).await.state, "stopped");
    assert!(!told(&w).await.contains("no longer has run"));
}

impl World {
    async fn node_url(&self, id: &'static str) -> String {
        self.app.ctx.db.read(move |c| c.query_row("SELECT base_url FROM machines WHERE id = ?1", [id], |r| r.get(0))).await.expect("url")
    }

    async fn move_node(&self, id: &'static str, url: String) {
        self.app.ctx.db.write(move |c| c.execute("UPDATE machines SET base_url = ?1 WHERE id = ?2", [url.as_str(), id])).await.expect("moved");
    }

    /// A child given up after a day of silence, on a node that is back now.
    async fn lost_after_silence(&self, node: &'static str) -> String {
        let id = self.child().await;
        let url = self.node_url(node).await;
        self.move_node(node, "http://127.0.0.1:9".into()).await;
        self.look().await;
        self.app.ctx.db.write(|c| c.execute("UPDATE subagents SET remote_silent_since = remote_silent_since - 90000000", [])).await.expect("aged");
        self.look().await;
        self.move_node(node, url).await;
        assert_eq!(self.row(&id).await.state, "lost");
        id
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follow_up_to_a_lost_child_starts_from_the_work_delivered_under_the_nodes_branch() {
    let w = world("recovers").await;
    let pc = w.pair("pc-recovers", 2).await;
    let id = w.lost_after_silence("pc-recovers").await;
    w.work_on_the_node(&pc, "calm-otter");
    let sent = w.ask(Verb::Send, &id, &[], json!({ "input": "now add a test" })).await;
    assert_eq!(sent.status, 200, "{}", sent.body);
    assert!(!sent.body["note"].as_str().unwrap_or_default().contains("not recovered"), "{}", sent.body);
    let branch = w.row(&id).await.branch.expect("branch");
    assert_eq!(git(&w.repo, &["show", &format!("{branch}:b.txt")]), "from the child");
    let run = lock(&pc).runs[1].clone();
    let file = w.base.join("next.bundle");
    std::fs::write(&file, decoded(&run)).expect("bundle");
    let base = run["baseBranch"].as_str().expect("branch");
    git(&w.repo, &["fetch", "-q", &file.to_string_lossy(), &format!("refs/heads/{base}:refs/checked/next")]);
    assert_eq!(git(&w.repo, &["show", "refs/checked/next:b.txt"]), "from the child");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follow_up_is_refused_and_the_run_kept_when_its_work_does_not_come_back() {
    for failing in ["bundle", "node"] {
        let w = world(&format!("kept-{failing}")).await;
        let pc = w.pair("pc-kept", 2).await;
        let id = w.lost_after_silence("pc-kept").await;
        w.work_on_the_node(&pc, "calm-otter");
        if failing == "bundle" {
            lock(&pc).bundle = None;
        } else {
            w.move_node("pc-kept", "http://127.0.0.1:9".into()).await;
        }
        let sent = w.ask(Verb::Send, &id, &[], json!({ "input": "now add a test" })).await;
        assert!(sent.status == 502 && said(&sent).contains("run run-1"), "{failing}: {} {}", sent.status, sent.body);
        let row = w.row(&id).await;
        assert_eq!((row.state.as_str(), row.remote_run_id.as_deref()), ("lost", Some("run-1")), "{failing}");
        let pc = lock(&pc);
        assert_eq!((pc.runs.len(), pc.cancelled.len()), (1, 0), "{failing}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follow_up_to_a_child_whose_run_is_gone_says_its_work_was_not_recovered() {
    let w = world("gone").await;
    let pc = w.pair("pc-gone", 2).await;
    let id = w.child().await;
    lock(&pc).forgot = true;
    w.look().await;
    let sent = w.ask(Verb::Send, &id, &[], json!({ "input": "try again" })).await;
    assert_eq!(sent.status, 200, "{}", sent.body);
    assert!(sent.body["note"].as_str().is_some_and(|n| n.contains("not recovered")), "{}", sent.body);
    assert!(lock(&pc).runs[1]["text"].as_str().is_some_and(|t| t.contains("not recovered")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_branch_of_a_run_replaced_meanwhile_is_not_planted_where_the_next_run_lands() {
    let w = world("replaced").await;
    let pc = w.pair("pc-replaced", 2).await;
    let id = w.child().await;
    // The old run has work of its own: planted under the child's branch it would refuse the next one.
    w.work_on_the_node(&pc, "first-run");
    let gate = Gate::default();
    lock(&pc).bundle_gate = Some(gate.clone());
    let old = look(&w.app.services.get::<Children>().0).await;
    gate.arrived.notified().await;

    assert_eq!(w.ask(Verb::Stop, &id, &[], json!({})).await.status, 200);
    lock(&pc).status = "in_progress";
    let following = w.ask(Verb::Send, &id, &[], json!({ "input": "do it again" })).await;
    assert_eq!(following.status, 200, "{}", following.body);
    gate.release.notify_one();
    for settled in old {
        settled.await.expect("settle");
    }
    let branch = w.row(&id).await.branch.expect("branch");
    assert_eq!(git(&w.repo, &["branch", "--list", &branch]), "");

    w.work_on_the_node(&pc, "second-run");
    for _ in 0..SETTLE_TRIES {
        w.look().await;
    }
    let row = w.row(&id).await;
    assert_eq!((row.state.as_str(), row.turns_reported), ("retired", 1));
    assert!(told(&w).await.contains("the table"));
    assert_eq!(git(&w.repo, &["show", &format!("{branch}:b.txt")]), "from the child");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follow_up_to_a_lost_child_whose_run_is_still_going_waits_for_that_run_again() {
    let w = world("still-going").await;
    let pc = w.pair("pc-still-going", 2).await;
    let id = w.lost_after_silence("pc-still-going").await;
    let sent = w.ask(Verb::Send, &id, &[], json!({ "input": "now add a test" })).await;
    assert!(sent.status == 409 && said(&sent).contains("still going"), "{} {}", sent.status, sent.body);
    {
        let pc = lock(&pc);
        assert_eq!((pc.runs.len(), pc.cancelled.len()), (1, 0));
    }
    let row = w.row(&id).await;
    assert_eq!((row.state.as_str(), row.remote_run_id.as_deref()), ("running", Some("run-1")));
    w.work_on_the_node(&pc, "late");
    w.look().await;
    let row = w.row(&id).await;
    assert_eq!((row.state.as_str(), row.turns_reported), ("retired", 2));
    assert!(told(&w).await.contains("the table"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follow_up_to_a_lost_child_hands_on_the_answer_its_delivered_run_had_written() {
    let w = world("answer").await;
    let pc = w.pair("pc-answer", 2).await;
    let id = w.lost_after_silence("pc-answer").await;
    w.work_on_the_node(&pc, "calm-otter");
    let sent = w.ask(Verb::Send, &id, &[], json!({ "input": "now add a test" })).await;
    assert_eq!(sent.status, 200, "{}", sent.body);
    assert!(sent.body["note"].as_str().is_some_and(|n| n.contains("the table")), "{}", sent.body);
    let text = lock(&pc).runs[1]["text"].as_str().expect("text").to_string();
    assert!(text.contains("Your answer to it:\nat work") || text.contains("Your answer to it:\nstarted"), "{text}");
}
