//! Parity driver of the access and MCP group: one JSON request per line on
//! stdin, one JSON answer per line on stdout. Fake ports, never the real world.

#[path = "../../tests/support/access_fakes.rs"]
mod fakes;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use futures_util::future::{BoxFuture, FutureExt};
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use topics_server_native_agent::access::{auth, base_url, cli_user_agent, login_source, model_catalog, usage_window, Access, AccessPorts, Env};
use topics_server_native_agent::api::{OnOutput, ToolImage};
use topics_server_native_agent::mcp::{client, fleet, oauth, McpFleet, McpOAuth};

struct World {
    access: Access,
    holds: Arc<fakes::Holds>,
    inheritance: Arc<fakes::Inheritance>,
    fleet: McpFleet,
    connections: HashMap<String, Arc<dyn client::McpConnection>>,
    signing: Option<BoxFuture<'static, bool>>,
}

fn creds_of(v: &Value) -> auth::Credentials {
    auth::Credentials {
        access_token: v["accessToken"].as_str().unwrap_or_default().into(),
        refresh_token: v["refreshToken"].as_str().unwrap_or_default().into(),
        expires_at: v["expiresAt"].as_f64().unwrap_or(f64::NAN),
        ..Default::default()
    }
}

fn token(result: Result<Option<String>, topics_server_native_agent::access::AuthError>) -> Value {
    match result {
        Ok(token) => json!({ "token": token }),
        Err(e) => json!({ "error": e.to_string() }),
    }
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|x| x.as_str().map(str::to_string)).collect()
}

fn rows(v: &Value) -> Vec<model_catalog::LiveModel> {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|r| model_catalog::LiveModel {
            id: r["id"].as_str().unwrap_or_default().into(),
            created_at: r["createdAt"].as_str().map(str::to_string),
            max_input_tokens: r["maxInputTokens"].as_f64(),
        })
        .collect()
}

fn images(found: Option<Vec<ToolImage>>, mut out: Value) -> Value {
    if let Some(found) = found {
        out["images"] = serde_json::to_value(found).unwrap_or_default();
    }
    out
}

fn whole(n: f64) -> Value {
    if n.fract() == 0.0 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

async fn run(world: &mut World, op: &str, a: &Value) -> Value {
    let access = &world.access;
    let text = |k: &str| a[k].as_str().unwrap_or_default();
    let number = |k: &str| a[k].as_f64().unwrap_or_default();
    let now = topics_server_core::js::now_ms;
    match op {
        "tokenUrl" => json!(auth::token_url_from_env(a["raw"].as_str(), "OAUTH_TOKEN_URL_OVERRIDE", "il refresh token")), // allow-italian: the log line's words
        "read" => access.auth.read_credentials(true).map_or(Value::Null, |c| {
            let mut out = c.creds.to_json();
            out["sourcePath"] = json!(c.source);
            out
        }),
        "getToken" => token(access.auth.access_token().await),
        "getTokens" => {
            let calls = (0..a["n"].as_u64().unwrap_or(1)).map(|_| access.auth.access_token());
            futures_util::future::join_all(calls).await.into_iter().map(token).collect()
        }
        "recover" => token(access.auth.recover_after_401(text("stale")).await),
        "switch" => token(access.auth.switch_account_after_exhaustion(text("stale"), a["untilMs"].as_i64()).await),
        "write" => json!({ "ok": access.auth.write_credentials(text("path"), &creds_of(&a["creds"])).is_ok() }),
        "unsaved" => json!(access.auth.unsaved_credentials_error().map(|e| e.split(": ").next().unwrap_or_default().to_string())),
        "has" => json!(access.auth.has_credentials()),
        "hasAtBoot" => json!(access.auth.has_credentials_at_boot()),
        "loginSource" => json!(login_source::claude_login_source(&access.auth)),
        "baseUrl" => json!(base_url::base_url(&access.env)),
        "messagesUrl" => json!(base_url::messages_url(&access.env)),
        "cwdHeader" => base_url::working_directory_header(a["workspace"].as_str(), &base_url::base_url(&access.env))
            .map_or_else(|| json!({}), |(k, v)| json!({ k: v })),
        "engineFree" => json!(base_url::engine_has_free_account(&access.env).await),
        "holdUntil" => whole(base_url::engine_hold_until(&access.env, number("since")).await),
        "gaveUp" => json!(base_url::engine_just_gave_up(&access.env, number("since"), number("answeredAt")).await),
        "userAgent" => json!(cli_user_agent::CliUserAgent::new(text("dir").into()).value()),
        "pickVersion" => json!(cli_user_agent::pick_cli_version(&strings(&a["installed"]), cli_user_agent::CLAUDE_CLI_VERSION_FLOOR)),
        "parseUsage" => usage_window::parse_usage(&a["json"]).to_json(),
        "holdFromUsage" => usage_window::hold_from_usage(&usage_window::parse_usage(&a["json"]), number("now"))
            .map_or(Value::Null, |h| json!({ "untilMs": whole(h.until_ms), "window": h.window, "reason": h.reason })),
        "fetchUsage" => access.usage.fetch_usage_as(text("token"), &access.auth).await.map_or(Value::Null, |u| u.to_json()),
        "saturation" => json!(access.usage.saturation_hold(text("token"), &access.auth, now()).await.map(whole)),
        "releaseFreed" => json!(access.usage.release_hold_if_freed(text("token"), &access.auth, now()).await),
        "releaseEngine" => {
            let env = access.env.clone();
            let probe: usage_window::EngineProbe = Arc::new(move || {
                let env = env.clone();
                async move { base_url::engine_has_free_account(&env).await }.boxed()
            });
            json!(access.usage.release_hold_if_engine_free(probe, now()).await)
        }
        "observe" => {
            let usage = usage_window::parse_usage(&a["json"]);
            access.usage.observe_plan_usage(Some(&usage), now());
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            Value::Null
        }
        "hold" => {
            let mut view = world.holds.view();
            if let Some(until) = view["untilMs"].as_f64() {
                view["untilMs"] = whole(until);
            }
            view
        }
        "modelsFromBody" => model_catalog::models_from_body(&a["body"]).map_or(Value::Null, |m| m.iter().map(|m| m.to_json()).collect()),
        "merge" => json!(model_catalog::merge_catalog(&fakes::Models, &strings(&a["fixed"]), &strings(&a["live"]))),
        "catalog" => json!(access.catalog.native_catalog(Some(&strings(&a["live"])))),
        "declared" => access
            .catalog
            .declared_windows(&strings(&a["models"]), &rows(&a["rows"]))
            .into_iter()
            .map(|(m, w)| (m, whole(w)))
            .collect::<Map<_, _>>()
            .into(),
        "served" => {
            let live = strings(&a["live"]);
            let catalog = access.catalog.native_catalog(Some(&live));
            json!(access.catalog.served_model_id(text("requested"), Some(&catalog), Some(&live)))
        }
        "newest" => json!(access.catalog.newest_claude_id(text("family"))),
        "liveModels" => access.catalog.live_models().await.iter().map(|m| m.to_json()).collect(),
        "flatten" => {
            let (content, found) = client::flatten_content(&a["result"]);
            images(found, json!({ "content": content }))
        }
        "connect" => match client::connect_mcp_server(text("name"), &a["def"], None, &fakes::ChildEnv).await {
            Ok(conn) => {
                let out = match conn.list_tools().await {
                    Ok(tools) => json!({
                        "transport": conn.transport(),
                        "listChanged": conn.list_changed(),
                        "tools": tools.into_iter().map(|t| t.name).collect::<Vec<_>>(),
                        "prompts": conn.list_prompts().await,
                    }),
                    Err(e) => json!({ "error": e.to_string() }),
                };
                world.connections.insert(text("name").into(), conn);
                out
            }
            Err(e) => json!({ "error": e.to_string() }),
        },
        "call" => match world.connections.get(text("name")) {
            Some(conn) => {
                let empty = Map::new();
                match conn.call_tool(text("tool"), a["args"].as_object().unwrap_or(&empty), None).await {
                    Ok(r) => images(r.images, json!({ "content": r.content, "isError": r.is_error })),
                    Err(e) => json!({ "error": e.to_string() }),
                }
            }
            None => Value::Null,
        },
        "toolName" => json!(fleet::mcp_tool_name(text("server"), text("tool"))),
        "remount" => {
            world.inheritance.set(&a["resolved"]);
            world.fleet.remount().await;
            Value::Null
        }
        "specs" => serde_json::to_value(world.fleet.tool_specs()).unwrap_or_default(),
        "status" => world.fleet.status(),
        "execute" => {
            let empty = Map::new();
            let said = Arc::new(Mutex::new(Vec::<String>::new()));
            let to = said.clone();
            let on_output: OnOutput = Arc::new(move |text: &str| to.lock().unwrap_or_else(|p| p.into_inner()).push(text.to_string()));
            let r = world.fleet.execute(text("tool"), a["input"].as_object().unwrap_or(&empty), Some(&on_output)).await;
            let said = said.lock().unwrap_or_else(|p| p.into_inner()).clone();
            images(r.images, json!({ "content": r.content, "isError": r.is_error.unwrap_or(false), "said": said }))
        }
        "closeFleet" => {
            world.fleet.close();
            world.connections.clear();
            Value::Null
        }
        "wwwAuth" => oauth::parse_www_authenticate(a["header"].as_str())
            .map_or(Value::Null, |c| json!({ "resourceMetadataUrl": c.resource_metadata_url, "scope": c.scope })),
        "metadataUrls" => oauth::authorization_server_metadata_urls(text("issuer")).map_or(json!("error"), |u| json!(u)),
        "resolved" => {
            world.inheritance.set(&a["resolved"]);
            Value::Null
        }
        "oauthStart" => match world.fleet.oauth().start_authorization(text("server")).await {
            Ok(start) => {
                world.signing = Some(start.completion);
                json!({ "url": start.authorize_url })
            }
            Err(e) => json!({ "error": e }),
        },
        "oauthWait" => match world.signing.take() {
            Some(done) => json!(done.await),
            None => Value::Null,
        },
        "header" => json!(world.fleet.oauth().authorization_header(text("server"), a["force"] == json!(true)).await),
        _ => json!({ "unknownOp": op }),
    }
}

#[tokio::main]
async fn main() {
    let darwin = std::env::var("DRIVER_DARWIN").as_deref() == Ok("1");
    let env = Env::new(|name| std::env::var(name).ok(), darwin);
    let holds = Arc::new(fakes::Holds::default());
    let access = Access::new(
        env.clone(),
        AccessPorts {
            files: Arc::new(fakes::Files),
            security: Arc::new(fakes::Security(std::env::var_os("DRIVER_SECURITY").map(Into::into))),
            holds: holds.clone(),
            models: Arc::new(fakes::Models),
        },
    );
    let inheritance = Arc::new(fakes::Inheritance::default());
    let sign_in = McpOAuth::new(Arc::new(topics_server_core::dirs::app_data_dir), inheritance.clone());
    let fleet = McpFleet::new(env, inheritance.clone(), Arc::new(fakes::ChildEnv), sign_in);
    let mut world = World { access, holds, inheritance, fleet, connections: HashMap::new(), signing: None };

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(request) = serde_json::from_str::<Value>(&line) else { continue };
        let answer = run(&mut world, request["op"].as_str().unwrap_or_default(), &request["args"]).await;
        println!("{}", json!({ "out": answer }));
    }
    world.fleet.close();
}
