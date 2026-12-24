//! The two HTTP reads of the money area that leave the machine: the usage hub
//! (`routes/hub.ts`, `hub-project-budget.ts`) and the profile of the plan login
//! (`quota-sampler.ts`). Blocking: call them off the async threads.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;

use super::js;
use super::ports::HubSource;

const HUB_DEFAULT_URL: &str = "http://127.0.0.1:3360";
const HUB_TIMEOUT: Duration = Duration::from_millis(2_000);
const PROFILE_URL: &str = "https://api.anthropic.com/api/oauth/profile";
const PROFILE_TIMEOUT: Duration = Duration::from_millis(20_000);

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(timeout)).build().into()
}

fn read_json(mut response: ureq::http::Response<ureq::Body>) -> Result<Value, String> {
    let text = response.body_mut().read_to_string().map_err(|e| e.to_string())?;
    js::parse_json(&text).ok_or_else(|| "the answer is not JSON".to_string())
}

/// `upstreamBase("TOPICS_HUB_URL", HUB_DEFAULT_URL)`: under e2e there is no default.
pub fn hub_base(explicit: Option<&str>, e2e: bool) -> Option<String> {
    match js::filled(explicit.map(str::trim)) {
        Some(url) => Some(url.trim_end_matches('/').to_string()),
        None => (!e2e).then(|| HUB_DEFAULT_URL.to_string()),
    }
}

/// The hub of this process's environment.
#[derive(Default)]
pub struct HttpHub;

impl HubSource for HttpHub {
    fn base(&self) -> Option<String> {
        let explicit = std::env::var("TOPICS_HUB_URL").ok();
        hub_base(explicit.as_deref(), std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1"))
    }

    fn get_json(&self, url: &str) -> Result<Value, String> {
        read_json(agent(HUB_TIMEOUT).get(url).call().map_err(|e| e.to_string())?)
    }

    fn post_json(&self, url: &str, body: &str) -> Result<bool, String> {
        match agent(HUB_TIMEOUT).post(url).header("content-type", "application/json").send(body) {
            Ok(response) => Ok(response.status().is_success()),
            Err(ureq::Error::StatusCode(_)) => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    }
}

/// The address of the login that owns the token, cached per token. `Ok(None)`:
/// the profile did not say.
#[derive(Default)]
pub struct ProfileEmail {
    by_token: Mutex<HashMap<String, String>>,
}

impl ProfileEmail {
    pub fn of(&self, token: &str) -> Result<Option<String>, String> {
        let mut known = self.by_token.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = known.get(token) {
            return Ok(Some(hit.clone()));
        }
        let read = agent(PROFILE_TIMEOUT)
            .get(PROFILE_URL)
            .header("Authorization", format!("Bearer {token}"))
            .header("anthropic-version", "2023-06-01")
            .header("anthropic-beta", "oauth-2025-04-20")
            .call();
        let body = match read {
            Ok(response) => read_json(response)?,
            Err(ureq::Error::StatusCode(_)) => return Ok(None),
            Err(error) => return Err(error.to_string()),
        };
        let email = js::filled(body["account"]["email"].as_str()).map(str::to_string);
        if let Some(email) = &email {
            known.insert(token.to_string(), email.clone());
        }
        Ok(email)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hub_has_no_default_address_under_e2e() {
        assert_eq!(hub_base(None, true), None);
        assert_eq!(hub_base(Some("  "), false).as_deref(), Some(HUB_DEFAULT_URL));
        assert_eq!(hub_base(Some("http://127.0.0.1:1//"), true).as_deref(), Some("http://127.0.0.1:1"));
    }
}
