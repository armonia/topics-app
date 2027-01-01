//! `server/routes/notice-preferences.ts`: where the notices of whoever asks go,
//! and the test of a type. The person is always the request's own identity.
//!
//! Changing the preferences is the person's; the test only refuses an agent.

use std::sync::{Arc, OnceLock};

use axum::body::Body;
use axum::extract::{Extension, Path, Request};
use axum::http::{header, HeaderValue};
use axum::response::Response;
use axum::routing::{get, post, put};
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_attention::api::PushService;
use topics_server_attention::notices::own_sound::{parse_own_sound, read_own_sound_name, read_own_sound_wav, write_own_sound};
use topics_server_attention::notices::preferences::{patch_notice_preference, preference_json, read_notice_preference, write_notice_preference};
use topics_server_attention::notices::test_notice::{NoticeTester, Test};
use topics_server_attention::notices::types::{NoticeDeviceChannel, NoticeType, NOTICE_SOUND_IDS, NOTICE_TYPES, OWN_SOUND_ID};
use topics_server_attention::notify::service::NoticeAudience;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{js, Ctx, Role};
use topics_server_hub::local::LocalHub;

use super::http;
use super::push::person_of;
use crate::wire::chat_around::person::Person;
use crate::App;

fn tester() -> &'static NoticeTester {
    static TESTER: OnceLock<NoticeTester> = OnceLock::new();
    TESTER.get_or_init(NoticeTester::default)
}

pub fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/notifications/preferences", get(list).put(change_many).fallback(http::unmatched))
        .route("/api/notifications/preferences/{type}", put(change).fallback(http::unmatched))
        .route("/api/notifications/own-sound", get(own_sound).put(keep_own_sound).fallback(http::unmatched))
        .route("/api/notifications/test", post(test).fallback(http::unmatched))
        .route("/api/notifications/test/{id}/answer", post(answer).fallback(http::unmatched))
}

async fn person(ctx: &Ctx) -> Result<String, Response> {
    let (device, guest) = (ctx.caller.device.clone(), ctx.caller.role == Some(Role::Guest));
    ctx.db.read(move |db| Ok(person_of(db, device.as_deref(), guest))).await.map_err(http::db_failed)
}

fn view(db: &Connection, person: &str, notice: NoticeType) -> Value {
    let mut out = Map::new();
    out.insert("type".into(), notice.as_str().into());
    out.extend(preference_json(&read_notice_preference(db, person, notice)));
    Value::Object(out)
}

fn list_view(db: &Connection, person: &str) -> Value {
    json!({ "types": NOTICE_TYPES.map(|t| view(db, person, t)), "sounds": NOTICE_SOUND_IDS, "ownSound": read_own_sound_name(db, person) })
}

async fn list(ctx: Ctx) -> Response {
    let me = match person(&ctx).await {
        Ok(me) => me,
        Err(response) => return response,
    };
    match ctx.db.read(move |db| Ok(list_view(db, &me))).await {
        Ok(list) => http::ok(list),
        Err(why) => http::db_failed(why),
    }
}

async fn own_sound(ctx: Ctx) -> Response {
    let me = match person(&ctx).await {
        Ok(me) => me,
        Err(response) => return response,
    };
    match ctx.db.read(move |db| read_own_sound_wav(db, &me)).await {
        Ok(Some(wav)) => {
            let mut response = Response::new(Body::from(wav));
            for (name, value) in [(header::CONTENT_TYPE, "audio/wav"), (header::CACHE_CONTROL, "no-store"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")] {
                response.headers_mut().insert(name, HeaderValue::from_static(value));
            }
            response
        }
        Ok(None) => http::error(404, "no sound of your own"),
        Err(why) => http::db_failed(why),
    }
}

/// Keeps the file and gives it to the type it was chosen for, in one write.
async fn keep_own_sound(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    if !person_for_own_setting(&Person::new(&app, &ctx), &parts, &bytes) {
        return refused("choosing where the person's notices go");
    }
    let body = http::parse(&bytes).unwrap_or(Value::Null);
    let Some(notice) = body["type"].as_str().and_then(NoticeType::parse) else { return http::error(400, "type must be a notice type") };
    let sound = match parse_own_sound(&body) {
        Ok(sound) => sound,
        Err(why) => return http::error(400, &why),
    };
    let me = match person(&ctx).await {
        Ok(me) => me,
        Err(response) => return response,
    };
    let written = ctx.db.write(move |db| {
        let now = js::iso_time(js::now_ms());
        let mut next = read_notice_preference(db, &me, notice);
        next.sound.on = true;
        next.sound.sound.id = OWN_SOUND_ID.into();
        let tx = db.unchecked_transaction()?;
        write_own_sound(&tx, &me, &sound, &now)?;
        write_notice_preference(&tx, &me, notice, &next, &now)?;
        tx.commit()?;
        Ok(list_view(db, &me))
    });
    match written.await {
        Ok(list) => http::ok(list),
        Err(why) => http::db_failed(why),
    }
}

/// `isPersonForOwnSetting`: the signature when a key is registered, the interface
/// when none is, unless the signature is asked for.
fn person_for_own_setting(person: &Person, parts: &axum::http::request::Parts, body: &[u8]) -> bool {
    let target = parts.uri.path_and_query().map_or("", |p| p.as_str());
    person.for_own_setting(parts.method.as_str(), target, &parts.headers, body)
}

fn refused(what: &str) -> Response {
    http::json(403, Person::only_body(what))
}

/// What each type is asked to change: `changes`, one patch per type, or `types` with the same `patch` for all.
fn wanted_changes(body: &Value) -> Option<Vec<(NoticeType, Value)>> {
    let wanted: Option<Vec<_>> = match body["changes"].as_object() {
        Some(changes) => changes.iter().map(|(name, patch)| Some((NoticeType::parse(name)?, patch.clone()))).collect(),
        None => body["types"].as_array()?.iter().map(|name| Some((NoticeType::parse(name.as_str()?)?, body["patch"].clone()))).collect(),
    };
    wanted.filter(|w| !w.is_empty())
}

/// A change to several types, in one transaction: one signature for all of them.
async fn change_many(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    if !person_for_own_setting(&Person::new(&app, &ctx), &parts, &bytes) {
        return refused("choosing where the person's notices go");
    }
    let body = http::parse(&bytes).unwrap_or(Value::Null);
    let Some(wanted) = wanted_changes(&body) else { return http::error(400, "types must be a list of notice types") };
    let me = match person(&ctx).await {
        Ok(me) => me,
        Err(response) => return response,
    };
    let written = ctx.db.write(move |db| {
        let now = js::iso_time(js::now_ms());
        let tx = db.unchecked_transaction()?;
        for (notice, patch) in wanted {
            let next = match patch_notice_preference(&read_notice_preference(&tx, &me, notice), &patch, notice) {
                Ok(next) => next,
                // Dropped without a commit: nothing of the change stays.
                Err(why) => return Ok(Err(why)),
            };
            if next.sound.sound.id == OWN_SOUND_ID && read_own_sound_name(&tx, &me).is_none() {
                return Ok(Err("no sound of your own".into()));
            }
            write_notice_preference(&tx, &me, notice, &next, &now)?;
        }
        tx.commit()?;
        Ok(Ok(list_view(db, &me)))
    });
    match written.await {
        Ok(Ok(list)) => http::ok(list),
        Ok(Err(why)) => http::error(400, &why),
        Err(why) => http::db_failed(why),
    }
}

async fn change(ctx: Ctx, Extension(app): Extension<Arc<App>>, Path(kind): Path<String>, request: Request) -> Response {
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    if !person_for_own_setting(&Person::new(&app, &ctx), &parts, &bytes) {
        return refused("choosing where the person's notices go");
    }
    let Some(notice) = NoticeType::parse(&kind) else { return http::error(404, "unknown notice type") };
    let me = match person(&ctx).await {
        Ok(me) => me,
        Err(response) => return response,
    };
    let body = http::parse(&bytes).unwrap_or(Value::Null);
    let written = ctx.db.write(move |db| {
        let next = match patch_notice_preference(&read_notice_preference(db, &me, notice), &body, notice) {
            Ok(next) => next,
            Err(why) => return Ok(Err(why)),
        };
        if next.sound.sound.id == OWN_SOUND_ID && read_own_sound_name(db, &me).is_none() {
            return Ok(Err("no sound of your own".into()));
        }
        write_notice_preference(db, &me, notice, &next, &js::iso_time(js::now_ms()))?;
        Ok(Ok(view(db, &me, notice)))
    });
    match written.await {
        Ok(Ok(view)) => http::ok(view),
        Ok(Err(why)) => http::error(400, &why),
        Err(why) => http::db_failed(why),
    }
}

async fn test(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    if !Person::new(&app, &ctx).by_interface(&parts.headers) {
        return refused("testing the person's notices");
    }
    let body = http::parse(&bytes).unwrap_or(Value::Null);
    let Some(notice) = body["type"].as_str().and_then(NoticeType::parse) else { return http::error(400, "type must be a notice type") };
    let only = match &body["channel"] {
        Value::Null => None,
        Value::String(channel) if channel == "mac" => Some(NoticeDeviceChannel::Mac),
        Value::String(channel) if channel == "phone" => Some(NoticeDeviceChannel::Phone),
        _ => return http::error(400, "channel must be mac or phone"),
    };
    let me = match person(&ctx).await {
        Ok(me) => me,
        Err(response) => return response,
    };
    let owner = me.clone();
    let read = ctx.db.read(move |db| {
        let setting = db.query_row("SELECT time_zone FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)).ok().flatten();
        Ok((read_notice_preference(db, &owner, notice), topics_server_prefs::zone::device(setting.as_deref()).name().to_string()))
    });
    let (preference, zone) = match read.await {
        Ok(read) => read,
        Err(why) => return http::db_failed(why),
    };
    let hub = app.services.find::<LocalHub>();
    let to_person = |person: &str, frame: Value| {
        let Some(hub) = &hub else { return 0 };
        // Which of the connected devices are the person's is read before the frame is queued.
        hub.send_to_windows(&frame, &|device| ctx.db.read_blocking(|db| Ok(person_of(db, device, false))).is_ok_and(|p| p == person))
    };
    let sender = app.services.get::<PushService>();
    let push = |notice, payload, channel| {
        let (sender, person_id) = (sender.clone(), me.clone());
        async move { sender.send_notice(notice, payload, Some(NoticeAudience { person_id, channel })).await }
    };
    let test = Test { person_id: &me, notice, only, preference, now_ms: js::now_ms(), device_zone: &zone };
    match tester().send(test, to_person, push).await {
        Ok(channels) => http::ok(json!({ "type": notice.as_str(), "channels": channels })),
        Err(many) => http::json(429, json!({ "error": "too many tests", "code": "rate_limited", "retryAfterMs": many.retry_after_ms })),
    }
}

async fn answer(ctx: Ctx, Extension(app): Extension<Arc<App>>, Path(id): Path<String>, request: Request) -> Response {
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    if !Person::new(&app, &ctx).by_interface(&parts.headers) {
        return refused("testing the person's notices");
    }
    let me = match person(&ctx).await {
        Ok(me) => me,
        Err(response) => return response,
    };
    let body = http::parse(&bytes).unwrap_or(Value::Null);
    if tester().answer(&me, &id, &body["banner"], &body["sound"]) {
        http::ok(json!({ "ok": true }))
    } else {
        http::error(404, "no test waits for this answer")
    }
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr};

    use topics_server_core::{Bun, Caller, Db, Events, SOLE_WRITER};
    use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};

    use super::*;

    /// The route is served by the whole app, with the defaults of a person who
    /// chose nothing (and of a database with no table of preferences yet).
    #[tokio::test(flavor = "multi_thread")]
    async fn the_five_types_are_listed_with_their_defaults() {
        let dir = std::env::temp_dir().join(format!("wire-notices-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
        let database = Database::open(&options, &SystemEnv).unwrap();
        let path = database.opened().path.clone();
        database.close(&SystemEnv).unwrap();
        let bun = Bun::new(1, "test");
        let ctx = Ctx { db: Db::new(Some(path), [SOLE_WRITER.to_string()]), home: dir.clone(), data_dir: dir.clone(), caller: Caller::unknown(), bun: bun.clone(), events: Events::new(bun) };
        let app = App::build(ctx, dir, 0);
        let owner = Caller { role: Some(Role::Owner), address: IpAddr::V4(Ipv4Addr::LOCALHOST), via_tunnel: false, ..Caller::unknown() };
        let (status, body) = topics_server_attention::inprocess::get(app.router(), app.ctx.clone(), owner, "/api/notifications/preferences").await.unwrap();
        assert_eq!(status, 200);
        assert_eq!(body["sounds"], json!(NOTICE_SOUND_IDS));
        assert_eq!(body["ownSound"], Value::Null);
        assert_eq!(body["types"].as_array().map(Vec::len), Some(5));
        assert_eq!(body["types"][0], json!({ "type": "decide", "mac": true, "phone": true, "sound": { "id": "classic", "volume": 50, "repeat": 1, "on": true, "quietHours": null, "againMin": null } }));
    }

    #[test]
    fn several_types_change_together_with_one_patch_or_one_each() {
        let names = |body: Value| wanted_changes(&body).map(|w| w.iter().map(|(t, p)| (t.as_str(), p.clone())).collect::<Vec<_>>());
        let quiet = json!({ "mac": false });
        assert_eq!(names(json!({ "types": ["look", "finished"], "patch": quiet })), Some(vec![("look", quiet.clone()), ("finished", quiet.clone())]));
        assert_eq!(names(json!({ "changes": { "look": quiet } })), Some(vec![("look", quiet.clone())]));
        for wrong in [json!({}), json!({ "changes": {} }), json!({ "types": [], "patch": quiet }), json!({ "changes": { "nope": quiet } }), json!({ "types": ["nope"] })] {
            assert_eq!(names(wrong), None);
        }
    }
}
