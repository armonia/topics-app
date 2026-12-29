//! What the chat left in the evidence folders, and the scheduled jobs that may start it.
//!
//! @covers CHAT-DELETE-01

use topics_server_worktrees::api::{CardCloser, CloseWaits};
use topics_server_worktrees::cleanup::stand_in::{ScriptedHost, StandIn};

use super::*;

/// The cleanup of an archived chat's evidence, armed, with a folder for the Trash.
fn arm_evidence_cleanup(app: &Arc<App>) {
    let root = app.ctx.home.clone();
    let host: ScriptedHost = serde_json::from_value(json!({
        "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7, "savedOnly": true },
        "trash": root.join("bin"),
        "reportDir": root.join("reports"),
    }))
    .expect("host");
    let ports: StandIn = serde_json::from_value(json!({})).expect("ports");
    let waits = CloseWaits { attempts: vec![Duration::from_millis(20); 3], ..CloseWaits::default() };
    crate::wire::worktrees::arm_closer_for_test(app, CardCloser::new(Arc::new(host), Arc::new(ports), app.ctx.db.clone(), root, waits));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_evidence_of_the_chat_goes_and_the_script_of_a_job_in_it_outlives_the_cleanup_of_archived_chats() {
    let f = fixture("evidence").await;
    let media = f.app.ctx.home.join("media");
    let evidence = media.join("chat-evidence/gone");
    // No message says who made them: a command did.
    let photo = file(evidence.join("frames/photo-from-a-command.png"), "x");
    let moved = file(media.join("chat-attachments/gone/photo-of-an-archived-chat.png"), "x");
    let script = file(evidence.join("send-the-evidence-report.sh"), "x");
    f.says("kept", "user", &format!("the evidence is in {0}/chat-evidence/<chat id>, ls {0}/*.webm {0}/chat-evidence/*/*.png", text(&media)), &json!([])).await;
    let jobs = json!([{ "id": "j1", "run": { "kind": "command", "argv": ["/bin/sh", text(&script)] } }]);
    file(f.app.ctx.home.join("engine/jobs.json"), &jobs.to_string());
    arm_evidence_cleanup(&f.app);

    // The rows do not go the first time: the chat stays archived, which is when that cleanup would act.
    // Not `f.write`: the server's one writer refuses every change of the schema.
    on_own_connection(&f.app.ctx, |db| db.execute_batch("CREATE TRIGGER hold BEFORE DELETE ON topics BEGIN SELECT RAISE(ABORT, 'held'); END")).expect("hold");
    let (token, files) = answered(&f).await;
    assert!(listed(&files, "files", "photo-from-a-command.png").is_some(), "{files}");
    assert!(listed(&files, "files", "photo-of-an-archived-chat.png").is_some(), "{files}");
    assert_eq!(listed(&files, "sharedFiles", "send-the-evidence-report.sh").map(|x| &x["reason"]), Some(&json!("startup")), "{files}");
    let (status, said) = f.remove(json!({ "token": token })).await;
    assert_eq!((status, &said["archived"]), (500, &json!(true)), "{said}");
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(script.exists(), "the cleanup of archived chats took it");
    assert!(!photo.exists() && !evidence.join("frames").exists() && !media.join("chat-attachments/gone").exists());

    on_own_connection(&f.app.ctx, |db| db.execute_batch("DROP TRIGGER hold")).expect("release");
    f.delete().await;
    assert!(script.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn with_scheduled_jobs_that_cannot_be_read_the_whole_chat_stays() {
    let f = fixture("jobs-broken").await;
    let shown = f.preview().await;
    file(f.app.ctx.home.join("engine/jobs.json"), "[{");
    let card = json!({ "storeId": shown["memoryCards"][0]["storeId"], "file": shown["memoryCards"][0]["file"] });
    let (status, said) = f.remove(json!({ "token": shown["token"], "cards": [card] })).await;
    assert_eq!((status, &said["failures"][0]["part"]), (500, &json!("files")), "{said}");
    assert_eq!(said["remaining"], json!(["memoryCards", "transcript", "memory", "search", "database"]));
    let mut all = vec![f.mine.clone(), f.topic_memory.clone(), f.cards.join("born.md"), f.cards.join("born2.md")];
    all.extend(f.transcripts.iter().cloned());
    all.retain(|p| !p.exists());
    assert!(all.is_empty(), "{all:?}");
}
