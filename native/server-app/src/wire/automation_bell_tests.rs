//! What a person does to an automation reaches the bell at once, not at the
//! next beat of the scheduler (AUTO-05).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_attention::api::{job_subject, AttentionStore};

use super::switch_on_tests::{ask, built};
use crate::App;

/// The state of the job on the bell, waited for up to two seconds: the timer of the scheduler is not started here.
async fn waits(app: &Arc<App>, id: &str, want: bool) -> Value {
    let store = app.services.find::<Mutex<AttentionStore>>().expect("the attention store");
    let mut last = Value::Null;
    for _ in 0..100 {
        last = store.lock().unwrap().get_attention(&job_subject(id));
        if (last["state"] == "needs-you") == want {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    last
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_and_an_ok_move_the_bell_at_once() {
    let (_at, app) = built("automation-bell").await;
    let job = json!({ "id": "flow", "name": "Release", "schedule": { "kind": "every", "minutes": 1000 },
        "action": { "kind": "workflow", "steps": [{ "title": "Publish", "ask": true, "action": { "kind": "command", "argv": ["true"], "cwd": "/" } }] } });
    let made = ask(&app, "POST", "/api/scheduled-jobs", job, false).await;
    assert_eq!(made.0, 201, "{}", made.1);
    let run = ask(&app, "POST", "/api/scheduled-jobs/flow/run", json!({}), false).await;
    assert_eq!(run.0, 202, "{}", run.1);
    assert_eq!(waits(&app, "flow", true).await["state"], "needs-you");
    let view = ask(&app, "GET", "/api/scheduled-jobs/flow", json!({}), false).await.1;
    let (run_id, step) = (view["asks"]["runId"].as_str().unwrap().to_string(), view["asks"]["step"].clone());
    let answered = ask(&app, "POST", &format!("/api/scheduled-jobs/flow/runs/{run_id}/approve"), json!({ "step": step }), false).await;
    assert_eq!(answered.0, 200, "{}", answered.1);
    assert_ne!(waits(&app, "flow", false).await["state"], "needs-you");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_switched_off_leaves_the_bell_and_one_never_switched_on_is_parked() {
    let (_at, app) = built("automation-put-away").await;
    let store = app.services.find::<Mutex<AttentionStore>>().expect("the attention store");
    let command = json!({ "kind": "command", "argv": ["true"], "cwd": "/" });
    let night = json!({ "id": "night", "name": "Night", "schedule": { "kind": "every", "minutes": 1000 }, "action": command });
    assert_eq!(ask(&app, "POST", "/api/scheduled-jobs", night, false).await.0, 201);
    app.ctx
        .db
        .write(|db| {
            db.execute("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at, finished_at) VALUES ('a', 'night', 'a', '2026-12-04T07:00:00.000Z', 'error', '2026-12-04T07:00:00.000Z', '2026-12-04T07:00:00.000Z')", [])?;
            Ok(())
        })
        .await
        .unwrap();
    let lit = |want: bool| {
        let (app, store) = (app.clone(), store.clone());
        async move {
            for _ in 0..100 {
                ask(&app, "GET", "/api/scheduled-jobs", json!({}), false).await;
                if (store.lock().unwrap().get_attention(&job_subject("night"))["lit"] == true) == want {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            false
        }
    };
    assert!(lit(true).await, "the failed round is on the bell");
    let off = ask(&app, "PATCH", "/api/scheduled-jobs/night", json!({ "enabled": false }), false).await;
    assert_eq!(off.0, 200, "{}", off.1);
    assert!(lit(false).await, "switched off, its failure is over");

    app.ctx
        .db
        .write(|db| {
            db.execute("UPDATE scheduled_jobs SET awaiting_owner = 1 WHERE id = 'night'", [])?;
            Ok(())
        })
        .await
        .unwrap();
    ask(&app, "GET", "/api/scheduled-jobs", json!({}), false).await;
    let parked = waits(&app, "night", true).await;
    assert_eq!((&parked["state"], &parked["reason"]), (&json!("needs-you"), &json!("parked")), "{parked}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_good_round_takes_the_failure_off_the_bell() {
    let (_at, app) = built("automation-recovered").await;
    let job = json!({ "id": "brief", "name": "Brief", "schedule": { "kind": "every", "minutes": 1000 }, "action": { "kind": "command", "argv": ["true"], "cwd": "/" } });
    assert_eq!(ask(&app, "POST", "/api/scheduled-jobs", job, false).await.0, 201);
    let store = app.services.find::<Mutex<AttentionStore>>().expect("the attention store");
    for (id, status, hour, lit) in [("a", "error", "07", true), ("b", "ok", "08", false)] {
        app.ctx
            .db
            .write(move |db| {
                let at = format!("2026-12-04T{hour}:00:00.000Z");
                db.execute("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at, finished_at) VALUES (?1, 'brief', ?1, ?3, ?2, ?3, ?3)", [id, status, &at])?;
                Ok(())
            })
            .await
            .unwrap();
        // Any request of the schedule reads the bell again.
        ask(&app, "GET", "/api/scheduled-jobs", json!({}), false).await;
        let mut now = Value::Null;
        for _ in 0..100 {
            now = store.lock().unwrap().get_attention(&job_subject("brief"));
            if now["lit"] == lit {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(now["lit"], lit, "after the {status} round: {now}");
    }
}
