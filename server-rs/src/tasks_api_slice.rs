//! The task and board routes (`native/server-tasks-api`) behind HTTP. The crate
//! decides every answer; here are the request off the wire and the response onto it.
//!
//! Built with no neighbours it claims NO route, so everything goes to Bun: the
//! integrator gives it the [`Ports`] once the voices behind them are ported.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{on, MethodFilter};
use axum::Router;
use topics_server_core::{Ctx, Reply, Role, Slice};
use topics_server_tasks_api::{Identity, Ports, TasksApi, ROUTES};

/// Bun's own limit on a request body.
const MAX_BODY: usize = 128 * 1024 * 1024;

#[derive(Default)]
pub struct Tasks(Option<Arc<TasksApi>>);

impl Tasks {
    #[allow(dead_code)] // called by the integrator once the ports have their owners
    pub fn new(ports: Arc<dyn Ports>) -> Self {
        Self(Some(Arc::new(TasksApi::new(ports))))
    }
}

impl Slice for Tasks {
    fn id(&self) -> &str {
        "tasks-api"
    }

    fn router(&self) -> Router<Ctx> {
        let Some(api) = &self.0 else { return Router::new() };
        ROUTES.iter().fold(Router::new(), |router, (method, path)| {
            let filter = match *method {
                "GET" => MethodFilter::GET,
                "POST" => MethodFilter::POST,
                "PUT" => MethodFilter::PUT,
                "PATCH" => MethodFilter::PATCH,
                _ => MethodFilter::DELETE,
            };
            let api = api.clone();
            router.route(path, on(filter, move |ctx: Ctx, req: Request| answer(api, ctx, req)))
        })
    }
}

fn identity(ctx: &Ctx) -> Option<Identity> {
    // Only `guest` changes what the routes do.
    let role = if ctx.caller.role? == Role::Guest { "guest" } else { "owner" };
    Some(Identity { role: role.into(), device_id: ctx.caller.device.clone() })
}

async fn answer(api: Arc<TasksApi>, ctx: Ctx, req: Request) -> Response {
    let (head, body) = req.into_parts();
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else { return Reply::error(413, "Payload Too Large") };
    let asked = topics_server_tasks_api::Request {
        method: head.method.as_str().to_string(),
        path: head.uri.path().to_string(),
        query: url::form_urlencoded::parse(head.uri.query().unwrap_or("").as_bytes()).into_owned().collect(),
        headers: head.headers.iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect(),
        body: body.to_vec(),
        identity: identity(&ctx),
    };
    // The database, git and the neighbours block: off the threads that move bytes.
    let Ok(outcome) = tokio::task::spawn_blocking(move || api.handle(&asked)).await else {
        return Reply::error(500, "Internal Server Error");
    };
    let Some(outcome) = outcome else { return Reply::error(404, "Not Found") };
    if !outcome.after.is_empty() {
        tokio::task::spawn_blocking(move || outcome.after.into_iter().for_each(|job| job()));
    }
    let mut response = Response::new(Body::from(outcome.reply.body));
    *response.status_mut() = StatusCode::from_u16(outcome.reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in outcome.reply.headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
            response.headers_mut().append(name, value);
        }
    }
    response
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use topics_server_core::{Bun, Caller, Db, Events};
    use topics_server_tasks_api::Forward;
    use tower::ServiceExt;

    use super::*;

    fn ctx() -> Ctx {
        let bun = Bun::new(9, "secret");
        Ctx {
            db: Db::new(None, []),
            home: Default::default(),
            data_dir: Default::default(),
            caller: Caller::unknown(),
            events: Events::new(bun.clone()),
            bun,
        }
    }

    async fn ask(slice: &Tasks, path: &str) -> (u16, String) {
        let request = Request::builder().uri(path).body(Body::empty()).unwrap();
        let response = slice.router().with_state(ctx()).oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        let body = axum::body::to_bytes(response.into_body(), MAX_BODY).await.unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn without_neighbours_it_claims_nothing_and_with_them_it_answers() {
        assert_eq!(ask(&Tasks::default(), "/api/all-boards/tasks/by-topic/x").await.0, 404);
        let call = |name: &str, _: Vec<Value>| Ok(if name == "constants" { json!({}) } else { Value::Null });
        let wired = Tasks::new(Arc::new(Forward { call, db: Db::new(None, []) }));
        assert_eq!(ask(&wired, "/api/all-boards/tasks/by-topic/x").await, (200, r#"{"task":null}"#.to_string()));
    }
}
