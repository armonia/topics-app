//! `/api/removed-folders*`: Topics' own Trash for who has only the app (WORKTREE-09).
//! The owner's alone: no allowlist of the access gate names these routes. Deleting is a
//! person's alone, and signed: with no key registered the mark of the interface is
//! all there is, and any process on this computer can write it.

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::Path;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::json;
use topics_server_core::{Ctx, Reply};
use topics_server_worktrees::api as wt;
use topics_server_worktrees::cleanup::disk::process_env;
use topics_server_worktrees::lifecycle::worktree_admin_dir;

use super::{delete_own_folder, has_system_trash, listed_own_trash, report_dir, restore_own_folder};
use crate::wire::chat_around::person::Person;
use crate::App;

const NOT_THERE: &str = "Nessuna cartella con questo nome nel cestino di Topics";

fn fell(error: tokio::task::JoinError) -> Response {
    eprintln!("[topics-trash] a request fell: {error}");
    Reply::error(500, "Internal Server Error")
}

/// A checkout git no longer knows: its project was moved or deleted while it was in there.
fn out_of_git(path: &std::path::Path) -> bool {
    // Empty for the files of a deleted chat, which went back to many places.
    path.is_absolute() && path.join(".git").is_file() && !worktree_admin_dir(path).is_some_and(|admin| admin.exists())
}

/// What came with a request, as the signature of a person covers it.
struct Asked {
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
}

/// A person first, then the folder: who is refused learns nothing of what is in there.
async fn delete_for_a_person(app: Arc<App>, ctx: Ctx, dir: PathBuf, id: String, asked: Asked) -> Response {
    let person = Person::new(&app, &ctx);
    let target = asked.uri.path_and_query().map_or("", |path| path.as_str());
    if !tokio::task::block_in_place(|| person.signed(asked.method.as_str(), target, &asked.headers, &asked.body)) {
        return Reply::json_status(403, Person::only_body("deleting a removed folder for good"));
    }
    match tokio::task::spawn_blocking(move || delete_own_folder(&app.ctx.db, &dir, &id)).await {
        Ok(Ok(true)) => Reply::json(json!({ "ok": true })),
        Ok(Ok(false)) => Reply::error(404, NOT_THERE),
        Ok(Err(why)) => Reply::error(409, &why),
        Err(error) => fell(error),
    }
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let weak = Arc::downgrade(app);
    let for_delete = weak.clone();
    // What is in there. The remotes are asked: off the async threads.
    let list = move || {
        let app = weak.upgrade();
        async move {
            let Some(app) = app else { return Reply::error(500, "Internal Server Error") };
            let listed = tokio::task::spawn_blocking(move || {
                // With no timer armed nothing deletes, and the note on disk is all there is.
                let clock = app.services.find::<wt::OwnTrashClock>().unwrap_or_default();
                listed_own_trash(&app.ctx.db, &wt::own_trash_dir(&process_env), &clock, &report_dir())
            })
            .await;
            // `own`: the folders go to Topics' own Trash here, so its section shows even empty.
            listed.map_or_else(fell, |folders| Reply::json(json!({ "own": !has_system_trash(), "folders": folders })))
        }
    };
    let restore = |Path(id): Path<String>| async move {
        match tokio::task::spawn_blocking(move || restore_own_folder(&id)).await {
            Ok(Ok(Some(path))) => Reply::json(json!({ "ok": true, "path": path.to_string_lossy(), "outOfGit": out_of_git(&path) })),
            Ok(Ok(None)) => Reply::error(404, NOT_THERE),
            Ok(Err(why)) => Reply::error(409, &why),
            Err(error) => fell(error),
        }
    };
    // What a person reads before they delete one.
    let inside = |Path(id): Path<String>| async move {
        match tokio::task::spawn_blocking(move || wt::inside_own_trash(&wt::own_trash_dir(&process_env), &id)).await {
            Ok(Ok(Some(inside))) => Reply::json(json!(inside)),
            Ok(Ok(None)) => Reply::error(404, NOT_THERE),
            Ok(Err(why)) => Reply::error(409, &why),
            Err(error) => fell(error),
        }
    };
    let delete = move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, Path(id): Path<String>, body: Bytes| {
        let app = for_delete.upgrade();
        async move {
            let Some(app) = app else { return Reply::error(500, "Internal Server Error") };
            delete_for_a_person(app, ctx, wt::own_trash_dir(&process_env), id, Asked { method, uri, headers, body }).await
        }
    };
    Router::new()
        .route("/api/removed-folders", get(list))
        .route("/api/removed-folders/{id}/restore", post(restore))
        .route("/api/removed-folders/{id}/inside", get(inside))
        .route("/api/removed-folders/{id}/delete", post(delete))
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderValue;
    use base64::Engine;
    use ed25519_dalek::{Signer, SigningKey};
    use sha2::{Digest, Sha256};
    use topics_server_core::js;
    use topics_server_system_around::security::person_key::PersonKeys;

    use super::*;

    fn base64_of(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn marked() -> HeaderMap {
        HeaderMap::from_iter([("x-topics-action-origin".parse().expect("name"), HeaderValue::from_static("interface"))])
    }

    fn path(id: &str) -> String {
        format!("/api/removed-folders/{id}/delete")
    }

    /// The used nonces are of the whole process: these begin as no other test's do.
    fn signed(key: &SigningKey, id: &str, nonce: u8) -> HeaderMap {
        let (ts, nonce) = (js::now_ms(), format!("de1e7e{nonce:026x}"));
        let digest: String = Sha256::digest(b"").iter().map(|b| format!("{b:02x}")).collect();
        let signature = key.sign(format!("v2\nPOST\n{}\n{digest}\n{ts}\n{nonce}", path(id)).as_bytes());
        let value = format!("{ts}.{nonce}.{}", base64_of(&signature.to_bytes()));
        let mut headers = marked();
        headers.insert("x-topics-person-signature", HeaderValue::from_str(&value).expect("header"));
        headers
    }

    /// @covers WORKTREE-09
    #[tokio::test(flavor = "multi_thread")]
    async fn only_a_signed_person_deletes_a_folder_and_only_one_that_waits_for_them() {
        let app = crate::wire::nodes::test_app("own-trash-delete");
        let keys = Arc::new(PersonKeys::new(app.ctx.home.clone(), None, None));
        app.services.put(keys.clone());
        let dir = app.ctx.home.join("removed-folders");
        let entry = |at: &str, task: Option<&str>, only_here: Option<&str>, looked_ms: i64| {
            let id = format!("{at}-aaaaaa");
            std::fs::create_dir_all(dir.join(&id).join("folder/out")).expect("mkdir");
            std::fs::write(dir.join(&id).join("folder/out/final.mp4"), "only here").expect("write");
            let card = json!({
                "version": 1, "id": id, "from": "/gone", "name": "work", "repo": null, "branch": null, "head": null,
                "task": task, "title": null, "only_here": only_here, "looked_ms": looked_ms, "at": "2026-12-01T00:00:00.000Z", "bytes": 9,
            });
            std::fs::write(dir.join(&id).join("entry.json"), card.to_string()).expect("write");
            id
        };
        let long_ago = js::now_ms() - 60_000;
        let waits = entry("1700000000001", None, Some("file ignorato suo: out/"), i64::MAX);
        let in_time = entry("1700000000002", None, None, i64::MAX);
        let of_a_card = entry("1700000000003", Some("t1"), Some("file ignorato suo: out/"), i64::MAX);
        let written_later = entry("1700000000004", None, None, long_ago);
        let open = "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1', 'p', 'a', 'todo', 'x', 'x')";
        app.ctx.db.write_blocking(|c| c.execute(open, [])).expect("card");
        let ask = |id: &str, headers: HeaderMap| {
            let asked = Asked { method: Method::POST, uri: path(id).parse().expect("uri"), headers, body: Bytes::new() };
            let (app, ctx, dir, id) = (app.clone(), app.ctx.clone(), dir.clone(), id.to_owned());
            async move { delete_for_a_person(app, ctx, dir, id, asked).await.status().as_u16() }
        };

        // No key on this computer: what the interface writes, any script can.
        assert_eq!(ask(&waits, HeaderMap::new()).await, 403);
        assert_eq!(ask(&waits, marked()).await, 403, "the mark alone is nobody");

        let (mine, theirs) = (SigningKey::from_bytes(&[41; 32]), SigningKey::from_bytes(&[42; 32]));
        keys.write(&base64_of(&mine.verifying_key().to_bytes()), false).expect("registered");
        let mut agent = signed(&mine, &waits, 1);
        agent.insert("x-daemon-token", HeaderValue::from_static("an-agent"));
        for (who, headers) in [("an agent", agent), ("the mark", marked()), ("another key", signed(&theirs, &waits, 2)), ("another folder", signed(&mine, &in_time, 3))] {
            assert_eq!(ask(&waits, headers).await, 403, "{who}");
        }
        assert!(dir.join(&waits).join("folder/out/final.mp4").exists());

        assert_eq!(ask(&in_time, signed(&mine, &in_time, 4)).await, 409, "it goes by itself");
        assert_eq!(ask(&of_a_card, signed(&mine, &of_a_card, 5)).await, 409, "its card is open");
        let nothing = "1700000000009-aaaaaa";
        assert_eq!(ask(nothing, signed(&mine, nothing, 6)).await, 404);
        assert!(dir.join(&in_time).exists() && dir.join(&of_a_card).exists());
        for (nonce, id) in [(7, &waits), (8, &written_later)] {
            assert_eq!(ask(id, signed(&mine, id, nonce)).await, 200);
            assert!(!dir.join(id).exists());
        }
    }
}
