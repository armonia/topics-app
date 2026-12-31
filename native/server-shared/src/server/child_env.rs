//! `scripts/lib/bridge/child-env.ts`: what a long-lived child process inherits.

use crate::api::Env;

pub fn without_gateway_token(env: &Env) -> Env {
    let mut out = env.clone();
    out.remove("GATEWAY_TOKEN");
    out.remove("TOPICS_SECRET_AGE_IDENTITY");
    out
}
