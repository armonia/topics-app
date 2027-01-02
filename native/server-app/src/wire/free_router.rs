//! `native/server-free-router` in the server without Bun: the router over the
//! server's database and credentials, and its routes under
//! `/api/providers/endpoints/free-router` (`routes/free-router.ts`).
//!
//! In the registry for the other areas: `Arc<FreeRouter>`.
//!
//! One difference from Bun: the Keychain item of the Cloudflare key is named
//! after one installation there, so it is not written here. It is read from
//! `TOPICS_FREE_CLOUDFLARE_KEYCHAIN` (`service:account`); unset, the key is
//! reported as missing.

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use axum::routing::{any, get};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::rusqlite::params_from_iter;
use topics_server_core::rusqlite::types::{Value as Sql, ValueRef};
use topics_server_core::{dirs, js, Ctx, Db, Reply};
use topics_server_free_router::{
    import_free_keys_from_keychain, nim_env_file, read_free_credentials, security_keychain_reader, CredentialName, Database, DbError,
    FreeRouter, FreeRouterDeps, HttpTransport, ImportOptions, KeychainSource, SqlUsageStore, SqlValue,
};

use crate::App;

const PREFIX: &str = "/api/providers/endpoints/free-router/v1";
/// `Bun.serve`'s default request limit: a long conversation is well over axum's.
const BODY_LIMIT: usize = 128 * 1024 * 1024;

/// The free router's database: the server's one, asked from synchronous code.
struct Ledger(Db);

fn bound(params: &[SqlValue]) -> Vec<Sql> {
    params
        .iter()
        .map(|p| match p {
            SqlValue::Null => Sql::Null,
            SqlValue::Int(i) => Sql::Integer(*i),
            SqlValue::Real(f) => Sql::Real(*f),
            SqlValue::Text(t) => Sql::Text(t.clone()),
        })
        .collect()
}

impl Database for Ledger {
    fn execute(&self, sql: &str, params: &[SqlValue]) -> Result<(), DbError> {
        let (db, sql, params) = (self.0.clone(), sql.to_string(), bound(params));
        let runtime = tokio::runtime::Handle::try_current().map_err(|e| DbError(e.to_string()))?;
        // The writer is async and the router records from a `poll`: a thread of
        // its own waits for it, on any kind of runtime.
        let write = move || runtime.block_on(db.write(move |c| c.execute(&sql, params_from_iter(params))));
        let written = topics_server_core::off_the_loop(|| std::thread::scope(|scope| scope.spawn(write).join()));
        match written {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(error)) => Err(DbError(error.to_string())),
            Err(_) => Err(DbError("the write did not finish".into())),
        }
    }

    fn query(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<Vec<SqlValue>>, DbError> {
        let params = bound(params);
        self.0
            .read_blocking(|c| {
                let mut statement = c.prepare(sql)?;
                let columns = statement.column_count();
                let rows = statement.query_map(params_from_iter(params), |row| {
                    (0..columns)
                        .map(|i| {
                            Ok(match row.get_ref(i)? {
                                ValueRef::Null => SqlValue::Null,
                                ValueRef::Integer(n) => SqlValue::Int(n),
                                ValueRef::Real(f) => SqlValue::Real(f),
                                ValueRef::Text(t) | ValueRef::Blob(t) => SqlValue::Text(String::from_utf8_lossy(t).into_owned()),
                            })
                        })
                        .collect()
                })?;
                rows.collect()
            })
            .map_err(|e| DbError(e.to_string()))
    }
}

/// `resolveSecretsDir`.
fn secrets_dir(app: &App) -> PathBuf {
    let set = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty());
    let own_state = set("TOPICS_DATA_DIR").is_some() || set("DATA_DIR").is_some();
    set("TOPICS_SECRETS_DIR")
        .filter(|_| !own_state)
        .map_or_else(|| dirs::state_dir(&app.root).join(".topics-secrets"), PathBuf::from)
}

struct Area {
    router: Arc<FreeRouter>,
    secrets: PathBuf,
    home: PathBuf,
}

pub fn install(app: &Arc<App>) {
    let transport = match HttpTransport::new() {
        Ok(transport) => transport,
        Err(error) => return eprintln!("[free-router] not started, its routes are not mounted: {error}"),
    };
    let secrets = secrets_dir(app);
    let keys = secrets.clone();
    let router = Arc::new(FreeRouter::new(FreeRouterDeps {
        usage: Arc::new(SqlUsageStore::new(Ledger(app.ctx.db.clone()))),
        credential: Arc::new(move |name: CredentialName| read_free_credentials(&keys).get(name.as_str()).and_then(Value::as_str).map(str::to_string)),
        transport: Arc::new(transport),
        now: Arc::new(js::now_ms),
        log: Arc::new(|line| println!("[free-router] {line}")),
    }));
    app.services.put(router.clone());
    app.services.put(Arc::new(Area { router, secrets, home: app.ctx.home.clone() }));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    app.services.find::<Area>().map_or_else(Router::new, routes)
}

fn routes(area: Arc<Area>) -> Router<Ctx> {
    Router::new()
        .route("/api/providers/endpoints/free-router/usage", get(usage_of_today))
        .route(&format!("{PREFIX}/"), any(v1))
        .route(&format!("{PREFIX}/{{*rest}}"), any(v1))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(axum::Extension(area))
}

pub fn start(_app: &Arc<App>) {}

type Shared = axum::Extension<Arc<Area>>;

fn usage_json(area: &Area) -> Result<Value, DbError> {
    Ok(area.router.usage_report(None)?.to_json())
}

async fn usage_of_today(axum::Extension(area): Shared) -> Response {
    match usage_json(&area) {
        Ok(usage) => Reply::json(json!({ "ok": true, "usage": usage })),
        Err(error) => Reply::error(500, &error.0),
    }
}

async fn v1(axum::Extension(area): Shared, method: Method, uri: Uri, body: Bytes) -> Response {
    let rest = uri.path().strip_prefix(PREFIX).unwrap_or("").trim_end_matches('/');
    let body: Option<Value> = serde_json::from_slice(&body).ok();
    match (method.as_str(), rest) {
        ("GET", "/models") => Reply::json(area.router.models()),
        ("GET", "/usage") => match usage_json(&area) {
            Ok(usage) => Reply::json(usage),
            Err(error) => Reply::error(500, &error.0),
        },
        ("POST", "/import-keys") => import_keys(area, body).await,
        ("POST", "/chat/completions") => chat(area, body).await,
        _ => Reply::json_status(404, json!({ "error": { "message": "not found" } })),
    }
}

async fn import_keys(area: Arc<Area>, body: Option<Value>) -> Response {
    let account = body.as_ref().and_then(|b| b["cloudflareAccount"].as_str()).map(str::to_string);
    let imported = tokio::task::spawn_blocking(move || {
        let cloudflare = std::env::var("TOPICS_FREE_CLOUDFLARE_KEYCHAIN").unwrap_or_default();
        let cloudflare = cloudflare.split_once(':');
        let item = |name, service, account| KeychainSource { name, service, account };
        let mut sources = vec![item(CredentialName::Gemini, "gemini", "api-key"), item(CredentialName::Groq, "groq", "api-key")];
        sources.extend(cloudflare.map(|(service, account)| item(CredentialName::Cloudflare, service, account)));
        sources.extend([
            item(CredentialName::Zai, "zai", "api"),
            item(CredentialName::Inception, "inception", "api"),
            item(CredentialName::Amd, "amd-token-factory", "api-key"),
        ]);
        let mut done = import_free_keys_from_keychain(&ImportOptions {
            secrets_dir: &area.secrets,
            sources: &sources,
            read_keychain: &security_keychain_reader,
            nim_env_file: &nim_env_file(&area.home),
            cloudflare_account: account.as_deref(),
        })?;
        if cloudflare.is_none() {
            // Where Bun lists it: after the two keys before it, if both are missing.
            let before = done.missing.iter().filter(|n| matches!(n, CredentialName::Gemini | CredentialName::Groq)).count();
            done.missing.insert(before, CredentialName::Cloudflare);
        }
        Ok::<_, std::io::Error>(done)
    })
    .await;
    match imported {
        Ok(Ok(done)) => {
            let names = |list: &[CredentialName]| list.iter().map(|n| n.as_str()).collect::<Vec<_>>();
            Reply::json(json!({ "imported": names(&done.imported), "missing": names(&done.missing) }))
        }
        Ok(Err(error)) => Reply::error(500, &error.to_string()),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

async fn chat(area: Arc<Area>, body: Option<Value>) -> Response {
    let Some(Value::Object(body)) = body else {
        return Reply::json_status(400, json!({ "error": { "message": "invalid JSON" } }));
    };
    let answer = match area.router.chat(&body).await {
        Ok(answer) => answer,
        Err(error) => return Reply::error(500, &error.to_string()),
    };
    let mut response = Response::new(Body::from_stream(answer.body));
    *response.status_mut() = StatusCode::from_u16(answer.status).unwrap_or(StatusCode::BAD_GATEWAY);
    for (name, value) in answer.headers {
        // Header values are Latin-1: one `char`, one byte.
        let bytes: Vec<u8> = value.chars().map(|c| c as u8).collect();
        let name = HeaderName::from_bytes(name.as_bytes()).unwrap_or(header::WARNING);
        if let Ok(value) = HeaderValue::from_bytes(&bytes) {
            response.headers_mut().append(name, value);
        }
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use topics_server_core::{rusqlite::Connection, SOLE_WRITER};
    use topics_server_free_router::{FreeUsageStore, TokenUsage};

    /// The single-threaded runtime: the write must not wait on its own thread.
    #[tokio::test]
    async fn the_usage_is_written_from_synchronous_code_and_read_back() {
        let path = std::env::temp_dir().join(format!("app-free-router-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE free_router_usage (day TEXT NOT NULL, channel TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0,
                 prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0,
                 estimated_tokens INTEGER NOT NULL DEFAULT 0, neurons REAL NOT NULL DEFAULT 0, PRIMARY KEY (day, channel))",
            )
            .unwrap();
        let store = SqlUsageStore::new(Ledger(Db::new(Some(path.clone()), [SOLE_WRITER.to_string()])));
        store.record("c", Some(TokenUsage { prompt_tokens: 3.0, completion_tokens: 4.0 }), 0.0, "2026-01-01").unwrap();
        let rows = store.rows("2026-01-01").unwrap();
        assert_eq!((rows["c"].requests, rows["c"].prompt_tokens, rows["c"].completion_tokens), (1.0, 3.0, 4.0));
        let _ = std::fs::remove_file(&path);
    }
}
