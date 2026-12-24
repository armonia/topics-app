//! Drives the library from the parity test: one JSON command per line on stdin,
//! one JSON answer per line on stdout. It is not a server and listens on nothing.

use std::collections::HashMap;
use std::future::poll_fn;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use futures_core::Stream;
use rusqlite::types::{Value as Sql, ValueRef};
use serde_json::{json, Map, Value};
use topics_server_free_router::*;

#[derive(Clone)]
struct Sqlite(Arc<Mutex<rusqlite::Connection>>);

fn db_error(e: rusqlite::Error) -> DbError {
    DbError(match e {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message,
        rusqlite::Error::SqlInputError { msg, .. } => msg,
        other => other.to_string(),
    })
}

fn bind(params: &[SqlValue]) -> Vec<Sql> {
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

impl Database for Sqlite {
    fn execute(&self, sql: &str, params: &[SqlValue]) -> Result<(), DbError> {
        let db = self.0.lock().map_err(|e| DbError(e.to_string()))?;
        db.execute(sql, rusqlite::params_from_iter(bind(params)))
            .map_err(db_error)?;
        Ok(())
    }

    fn query(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<Vec<SqlValue>>, DbError> {
        let db = self.0.lock().map_err(|e| DbError(e.to_string()))?;
        let mut statement = db.prepare(sql).map_err(db_error)?;
        let columns = statement.column_count();
        let mut rows = statement
            .query(rusqlite::params_from_iter(bind(params)))
            .map_err(db_error)?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(db_error)? {
            let mut values = Vec::with_capacity(columns);
            for i in 0..columns {
                values.push(match row.get_ref(i).map_err(db_error)? {
                    ValueRef::Integer(n) => SqlValue::Int(n),
                    ValueRef::Real(f) => SqlValue::Real(f),
                    ValueRef::Text(t) => SqlValue::Text(String::from_utf8_lossy(t).into_owned()),
                    _ => SqlValue::Null,
                });
            }
            out.push(values);
        }
        Ok(out)
    }
}

/// Sends the channel URLs to the local fake endpoints.
struct Rewritten {
    inner: HttpTransport,
    rules: Vec<(String, String)>,
}

impl Transport for Rewritten {
    fn post(
        &self,
        mut request: UpstreamRequest,
    ) -> BoxFuture<'_, Result<UpstreamResponse, TransportError>> {
        if let Some((from, to)) = self
            .rules
            .iter()
            .find(|(from, _)| request.url.starts_with(from.as_str()))
        {
            request.url = format!("{to}{}", &request.url[from.len()..]);
        }
        self.inner.post(request)
    }
}

struct Session {
    router: FreeRouter,
    store: Arc<SqlUsageStore<Sqlite>>,
    db: Sqlite,
    now: Arc<AtomicI64>,
    log: Arc<Mutex<Vec<String>>>,
}

fn text<'a>(command: &'a Value, key: &str) -> &'a str {
    command[key].as_str().unwrap_or_default()
}

fn object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn session(command: &Value) -> Result<Session, String> {
    let db = Sqlite(Arc::new(Mutex::new(
        rusqlite::Connection::open_in_memory().map_err(|e| e.to_string())?,
    )));
    db.0.lock()
        .map_err(|e| e.to_string())?
        .execute_batch(text(command, "migration"))
        .map_err(|e| e.to_string())?;
    let store = Arc::new(SqlUsageStore::new(db.clone()));
    let now = Arc::new(AtomicI64::new(command["now"].as_i64().unwrap_or(0)));
    let log = Arc::new(Mutex::new(Vec::new()));
    let credentials: HashMap<String, String> = object(&command["credentials"])
        .into_iter()
        .filter_map(|(k, v)| Some((k, v.as_str()?.to_owned())))
        .collect();
    let rules = object(&command["rewrite"])
        .into_iter()
        .filter_map(|(k, v)| Some((k, v.as_str()?.to_owned())))
        .collect();
    let (clock, lines) = (now.clone(), log.clone());
    let router = FreeRouter::new(FreeRouterDeps {
        usage: store.clone(),
        credential: Arc::new(move |name| credentials.get(name.as_str()).cloned()),
        transport: Arc::new(Rewritten {
            inner: HttpTransport::new().map_err(|e| e.to_string())?,
            rules,
        }),
        now: Arc::new(move || clock.load(Ordering::SeqCst)),
        log: Arc::new(move |line| {
            if let Ok(mut lines) = lines.lock() {
                lines.push(line.to_owned());
            }
        }),
    });
    Ok(Session {
        router,
        store,
        db,
        now,
        log,
    })
}

async fn chat(session: &Session, command: &Value) -> Value {
    let mut response = match session.router.chat(&object(&command["body"])).await {
        Ok(response) => response,
        Err(e) => return json!({ "throws": e.to_string() }),
    };
    let headers: Map<String, Value> = response
        .headers
        .iter()
        .map(|(k, v)| (k.to_ascii_lowercase(), Value::from(v.as_str())))
        .collect();
    let status = response.status;
    if command["cancel"].as_bool() == Some(true) {
        let piece = poll_fn(|cx| Pin::new(&mut response.body).poll_next(cx)).await;
        let read = piece
            .and_then(Result::ok)
            .map(|b| String::from_utf8_lossy(&b).into_owned());
        drop(response);
        return json!({ "status": status, "headers": headers, "read": read });
    }
    match response.body.collect().await {
        Ok(body) => {
            json!({ "status": status, "headers": headers, "body": String::from_utf8_lossy(&body) })
        }
        Err(e) => json!({ "status": status, "headers": headers, "breaks": e.to_string() }),
    }
}

fn channel_json(c: &FreeChannel) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), Value::from(c.id.as_ref()));
    out.insert("aa".into(), json!(c.aa));
    if let Some(base) = &c.base {
        out.insert("base".into(), Value::from(base.as_ref()));
    }
    out.insert("model".into(), Value::from(c.model.as_ref()));
    // A broken provider has no `key` at all in Bun, a keyless one has `null`.
    if c.base.is_some() {
        out.insert("key".into(), json!(c.key.map(CredentialName::as_str)));
    }
    if let Some(name) = c.account_key {
        out.insert("accountKey".into(), Value::from(name.as_str()));
    }
    if let Some(cap) = c.cap {
        let unit = if cap.unit == CapUnit::Tokens {
            "tokens"
        } else {
            "requests"
        };
        out.insert(
            "cap".into(),
            json!({ "unit": unit, "limit": cap.limit, "period": "day" }),
        );
    }
    if let Some(n) = c.daily_neurons {
        out.insert("dailyNeurons".into(), Value::from(n));
    }
    if let Some(note) = c.note {
        out.insert("note".into(), Value::from(note));
    }
    Value::Object(out)
}

fn names(list: &[CredentialName]) -> Vec<&'static str> {
    list.iter().map(|n| n.as_str()).collect()
}

fn usage_of(value: &Value) -> Option<TokenUsage> {
    Some(TokenUsage {
        prompt_tokens: value["prompt_tokens"].as_f64()?,
        completion_tokens: value["completion_tokens"].as_f64()?,
    })
}

fn import(command: &Value) -> Value {
    let listed: Vec<(CredentialName, String, String)> = command["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| {
            Some((
                CredentialName::parse(text(s, "name"))?,
                text(s, "service").to_owned(),
                text(s, "account").to_owned(),
            ))
        })
        .collect();
    let sources: Vec<KeychainSource> = listed
        .iter()
        .map(|(name, service, account)| KeychainSource {
            name: *name,
            service,
            account,
        })
        .collect();
    let answers = object(&command["keychain"]);
    let real = command["keychain"].is_null();
    let read = move |service: &str, account: &str| -> std::io::Result<Option<String>> {
        if real {
            return security_keychain_reader(service, account);
        }
        Ok(answers
            .get(service)
            .and_then(Value::as_str)
            .map(str::to_owned))
    };
    let result = import_free_keys_from_keychain(&ImportOptions {
        secrets_dir: Path::new(text(command, "dir")),
        sources: &sources,
        read_keychain: &read,
        nim_env_file: &PathBuf::from(text(command, "envFile")),
        cloudflare_account: command["account"].as_str(),
    });
    match result {
        Ok(r) => json!({ "imported": names(&r.imported), "missing": names(&r.missing) }),
        Err(_) => json!({ "throws": true }),
    }
}

async fn answer(current: &mut Option<Session>, command: &Value) -> Value {
    let cmd = text(command, "cmd");
    // Pure functions, no session needed.
    match cmd {
        "new" => {
            return match session(command) {
                Ok(s) => {
                    *current = Some(s);
                    json!(true)
                }
                Err(e) => json!({ "driverError": e }),
            }
        }
        "chainFor" => return chain_for(command["model"].as_str()).iter().map(channel_json).collect(),
        "utcDay" => return command["now"].as_i64().and_then(utc_day).map_or(json!({ "throws": true }), Value::from),
        "extractUsage" => {
            return extract_usage(text(command, "data").as_bytes())
                .map_or(Value::Null, |u| json!({ "prompt_tokens": u.prompt_tokens, "completion_tokens": u.completion_tokens }))
        }
        "neuronsEstimate" => return json!(neurons_estimate(&object(&command["body"]))),
        "readKeys" => return Value::Object(read_free_credentials(Path::new(text(command, "dir")))),
        "saveKeys" => {
            return match save_free_credentials(&object(&command["entries"]), Path::new(text(command, "dir"))) {
                Ok(saved) => json!(names(&saved)),
                Err(_) => json!({ "throws": true }),
            }
        }
        "nimEnvFile" => return json!(nim_env_file(Path::new(text(command, "home")))),
        "envValue" => return json!(read_env_file_value(Path::new(text(command, "path")), text(command, "variable"))),
        "import" => return import(command),
        "keychain" => {
            return match security_keychain_reader(text(command, "service"), text(command, "account")) {
                Ok(value) => json!(value),
                Err(_) => json!({ "throws": true }),
            }
        }
        _ => {}
    }
    let Some(s) = current else {
        return json!({ "driverError": "no session" });
    };
    let thrown = |e: DbError| json!({ "throws": e.0 });
    match cmd {
        "chat" => chat(s, command).await,
        "advance" => {
            s.now.fetch_add(command["ms"].as_i64().unwrap_or(0), Ordering::SeqCst);
            json!(0)
        }
        "benched" => json!(s.router.benched(text(command, "id")).map(BenchReason::as_str)),
        "models" => s.router.models(),
        "report" => s.router.usage_report(command["day"].as_str()).map_or_else(thrown, |r| r.to_json()),
        "storeReport" => free_usage_report(s.store.as_ref(), text(command, "day"), &|_| None).map_or_else(thrown, |r| r.to_json()),
        "record" => s
            .store
            .record(text(command, "channel"), usage_of(&command["usage"]), command["estimate"].as_f64().unwrap_or(0.0), text(command, "day"))
            .map_or_else(thrown, |()| Value::Null),
        "budgetTake" => match chain_for(Some(text(command, "channel"))).first() {
            Some(channel) => s
                .store
                .budget_take(channel, &object(&command["body"]), text(command, "day"))
                .map_or_else(thrown, Value::from),
            None => json!({ "driverError": "no channel" }),
        },
        "rows" => match s.store.rows(text(command, "day")) {
            Ok(rows) => {
                let mut rows: Vec<UsageRow> = rows.into_values().collect();
                rows.sort_by(|a, b| a.channel.cmp(&b.channel));
                rows.iter()
                    .map(|r| json!([r.channel, r.requests, r.prompt_tokens, r.completion_tokens, r.estimated_tokens]))
                    .collect()
            }
            Err(e) => thrown(e),
        },
        "dump" => s
            .db
            .query("SELECT day, channel, requests, prompt_tokens, completion_tokens, estimated_tokens, neurons FROM free_router_usage ORDER BY day, channel", &[])
            .map_or_else(thrown, |rows| {
                rows.iter()
                    .map(|row| {
                        row.iter()
                            .map(|v| match v {
                                SqlValue::Int(i) => json!(i),
                                SqlValue::Real(f) => json!(f),
                                SqlValue::Text(t) => json!(t),
                                SqlValue::Null => Value::Null,
                            })
                            .collect::<Value>()
                    })
                    .collect()
            }),
        "sql" => s.db.execute(text(command, "sql"), &[]).map_or_else(thrown, |()| Value::Null),
        "log" => json!(s.log.lock().map(|mut l| std::mem::take(&mut *l)).unwrap_or_default()),
        _ => json!({ "driverError": "unknown command" }),
    }
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let mut current = None;
    let mut out = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let reply = match serde_json::from_str::<Value>(&line?) {
            Ok(command) => answer(&mut current, &command).await,
            Err(e) => json!({ "driverError": e.to_string() }),
        };
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}
