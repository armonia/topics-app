//! `server/routes/open.ts`: what is open, and where the registries disagree.
//! Read only, always.

use axum::http::Method;
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::Ctx;
use topics_server_shared::services::retirement::list_open;

use super::http;

pub fn router() -> Router<Ctx> {
    Router::new().route("/api/open", any(open))
}

async fn open(ctx: Ctx, method: Method) -> Response {
    if method != Method::GET {
        return http::unmatched().await;
    }
    let listed = match ctx.db.read(|db| Ok(list_open(db))).await {
        Ok(listed) => listed,
        Err(error) => return http::db_failed(error),
    };
    let inventory = match listed.and_then(|inventory| serde_json::to_value(inventory).map_err(|e| e.to_string())) {
        Ok(Value::Object(inventory)) => inventory,
        Ok(_) => return http::error(500, "internal error"),
        Err(why) => return http::error(500, &why),
    };
    let count = |key: &str| inventory.get(key).and_then(Value::as_array).map_or(0, Vec::len);
    let counts = json!({ "topics": count("topics"), "terminals": count("terminals"), "divergences": count("divergences") });
    let mut answer = inventory;
    answer.insert("counts".into(), counts);
    http::ok(Value::Object(answer))
}
