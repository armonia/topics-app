//! The mail reading tools, the waits for a mail, a pull request and a local fact.

use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use topics_server_attention::api::{handle_mail_read, mail_wait_screen_routes, merge_mailboxes, parse_mailboxes, LocalWaitError, LocalWaits, MailWaits, NewLocalWait, WaitError, WaitOwnerKind};
use topics_server_attention::ports::inbox::{AdapterCall, AdapterResult, BoxFuture, Commands};
use topics_server_attention::post::waits::store::{get_wait, NewWait};
use topics_server_review::api::ci::{NewPrWait, PrWaitError, PrWaits};
use topics_server_tasks_api::{Answer, PortError};

use super::{app_setting, arg, failed, filled, first, missing, not_wired, read, text, Env};

pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    Some(match name {
        "mail_read" => mail_read(env, first(args), arg(args, 1)),
        "mail_wait_screen_routes" => screen_routes(env, first(args), text(arg(args, 1)), arg(args, 2)),
        "mail_waits_create" => create_wait(env, arg(args, 0)),
        "mail_waits_get" => get(env, first(args)),
        "mail_waits_cancel" => match env.app.services.find::<MailWaits>() {
            Some(waits) => waits.cancel(first(args)).map(|done| json!(done)).map_err(refused),
            None => missing("server-attention::MailWaits::cancel"),
        },
        "pr_waits_create" => create_pr_wait(env, arg(args, 0)),
        "pr_waits_get" => with_pr(env, |waits| Ok(block(waits.get(first(args))).map_err(failed)?.map_or(Value::Null, |w| json!(w)))),
        "pr_waits_cancel" => with_pr(env, |waits| block(waits.cancel(first(args))).map(|done| json!(done)).map_err(failed)),
        "local_waits_create" => with_local(env, |waits| block(create_local_wait(waits, arg(args, 0)))),
        "local_waits_get" => with_local(env, |waits| Ok(block(waits.get(first(args))).map_err(failed)?.map_or(Value::Null, |w| w.view()))),
        "local_waits_cancel" => with_local(env, |waits| block(waits.cancel(first(args))).map(|done| json!(done)).map_err(failed)),
        "local_waits_open" => with_local(env, |waits| {
            let open = block(waits.open(arg(args, 0).as_str())).map_err(failed)?;
            Ok(open.iter().map(|w| w.view()).collect())
        }),
        _ => return None,
    })
}

fn block<T>(work: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Handle::current().block_on(work)
}

fn with_pr(env: &Env, ask: impl FnOnce(&PrWaits) -> Answer) -> Answer {
    env.app.services.find::<PrWaits>().map_or_else(|| missing("server-review::PrWaits"), |waits| ask(&waits))
}

fn with_local(env: &Env, ask: impl FnOnce(&LocalWaits) -> Answer) -> Answer {
    env.app.services.find::<LocalWaits>().map_or_else(|| missing("server-attention::LocalWaits"), |waits| ask(&waits))
}

async fn create_local_wait(waits: &LocalWaits, raw: &Value) -> Answer {
    let optional = |key: &str| raw[key].as_str().map(String::from);
    let new = NewLocalWait {
        session_key: text(&raw["sessionKey"]).to_string(),
        path: optional("path"),
        pid: raw["pid"].as_f64(),
        launchd_label: optional("launchdLabel"),
        contains: optional("contains"),
        changed: raw["changed"] == true,
        expires_at: optional("expiresAt"),
        expires_in_minutes: raw["expiresInMinutes"].as_f64(),
    };
    let (wait, happened) = waits.create(new).await.map_err(|error| {
        let mut out = failed(&error);
        if matches!(error, LocalWaitError::Refused(_)) {
            out.name = "LocalWaitRefused".into();
        }
        out
    })?;
    let mut told = wait.view();
    told["state"] = json!(wait.state);
    Ok(json!({ "wait": told, "happened": happened }))
}

/// Runs a mailbox adapter.
struct Spawner;

impl Commands for Spawner {
    fn base_env(&self) -> Vec<(String, String)> {
        std::env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .filter(|(k, _)| k != "GATEWAY_TOKEN" && k != "TOPICS_SECRET_AGE_IDENTITY")
            .collect()
    }

    fn which(&self, name: &str) -> Option<String> {
        if name.contains('/') {
            return std::path::Path::new(name).is_file().then(|| name.to_string());
        }
        let path = std::env::var_os("PATH")?;
        std::env::split_paths(&path).map(|dir| dir.join(name)).find(|p| p.is_file()).map(|p| p.display().to_string())
    }

    fn run(&self, call: AdapterCall, timeout_ms: u64) -> BoxFuture<'_, Result<AdapterResult, String>> {
        Box::pin(async move {
            let (program, args) = call.argv.split_first().ok_or("no command")?;
            let mut child = tokio::process::Command::new(program)
                .args(args)
                .env_clear()
                .envs(call.env)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|e| e.to_string())?;
            let stdin = child.stdin.take();
            let request = call.stdin;
            // Written while the output is read: a large request cannot block both sides.
            let feed = async move {
                if let Some(mut stdin) = stdin {
                    let _ = stdin.write_all(request.as_bytes()).await;
                }
            };
            let run = async { tokio::join!(feed, child.wait_with_output()).1 };
            match tokio::time::timeout(Duration::from_millis(timeout_ms), run).await {
                Ok(Ok(out)) => Ok(AdapterResult {
                    exit_code: out.status.code().map_or(-1, i64::from),
                    timed_out: false,
                    stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                }),
                Ok(Err(e)) => Err(e.to_string()),
                Err(_) => Ok(AdapterResult { exit_code: -1, timed_out: true, stdout: String::new() }),
            }
        })
    }
}

fn mail_read(env: &Env, op: &str, body: &Value) -> Answer {
    let environment = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
    // A broken or absent send environment declares no mailbox.
    let accounts: Vec<(String, String)> = topics_server_system_around::api::read_mail_config(&environment)
        .map(|c| c.accounts.into_iter().map(|a| (a.name, a.address)).collect())
        .unwrap_or_default();
    let boxes = merge_mailboxes(parse_mailboxes(app_setting(env, "mailboxes_json")?.as_deref()), &accounts);
    let run = handle_mail_read(&env.app.ctx.db, &boxes, &Spawner, op, Some(body));
    let (status, body) = tokio::runtime::Handle::current().block_on(run).map_err(PortError::new)?;
    Ok(json!({ "status": status, "body": body }))
}

fn refused(error: WaitError) -> PortError {
    let mut out = failed(&error);
    if matches!(error, WaitError::Refused(_)) {
        out.name = "WaitRefused".into();
    }
    out
}

fn screen_routes(env: &Env, method: &str, pathname: &str, query: &Value) -> Answer {
    let query: Vec<(String, String)> = serde_json::from_value(query.clone()).map_err(failed)?;
    let Some(waits) = env.app.services.find::<MailWaits>() else {
        // Bun's answer without the service is an empty list, which would hide the open rows here.
        return Err(not_wired("server-attention::MailWaits"));
    };
    let answer = mail_wait_screen_routes(Some(&waits), method, pathname, &query).map_err(refused)?;
    Ok(answer.map_or(Value::Null, |(status, body)| json!({ "status": status, "body": body })))
}

fn create_wait(env: &Env, raw: &Value) -> Answer {
    let Some(waits) = env.app.services.find::<MailWaits>() else { return missing("server-attention::MailWaits::create") };
    let optional = |key: &str| raw[key].as_str().map(String::from);
    let required = |key: &str| text(&raw[key]).to_string();
    let created = waits
        .create(NewWait {
            id: String::new(),
            owner_kind: match filled(&raw["ownerKind"]) {
                Some("card") => Some(WaitOwnerKind::Card),
                Some("chat") => Some(WaitOwnerKind::Chat),
                _ => None,
            },
            owner_id: required("ownerId"),
            mailbox: required("mailbox"),
            from: required("from"),
            subject_contains: optional("subjectContains"),
            thread_id: optional("threadId"),
            in_reply_to: optional("inReplyTo"),
            since: optional("since"),
            expires_at: required("expiresAt"),
        })
        .map_err(refused)?;
    value!(created)
}

fn get(env: &Env, id: &str) -> Answer {
    let id = id.to_string();
    value!(read(env, move |c| get_wait(c, &id))?)
}

fn create_pr_wait(env: &Env, raw: &Value) -> Answer {
    let Some(waits) = env.app.services.find::<PrWaits>() else { return missing("server-review::PrWaits::create") };
    let new = NewPrWait {
        session_key: text(&raw["sessionKey"]).to_string(),
        repo: text(&raw["repo"]).to_string(),
        pr_number: raw["prNumber"].as_f64().unwrap_or(f64::NAN),
        until: text(&raw["until"]).to_string(),
        expires_at: text(&raw["expiresAt"]).to_string(),
    };
    let wait = tokio::runtime::Handle::current().block_on(waits.create(new)).map_err(|error| {
        let mut out = failed(&error);
        if matches!(error, PrWaitError::Refused(_)) {
            out.name = "PrWaitRefused".into();
        }
        out
    })?;
    value!(wait)
}
