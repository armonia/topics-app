//! `fetchCheckedEndpoint` (`lib/private-endpoint-url.ts`) over the network:
//! every hop is checked, redirects are followed by hand and credentials stop at
//! their origin.

use async_trait::async_trait;
use topics_server_agents_around::services::private_endpoint_url::{check_endpoint_url, SystemResolver};

use crate::openai::ports::{EndpointFetch, EndpointFetchError, EndpointRequest};

const MAX_REDIRECTS: usize = 5;

#[derive(Clone)]
pub struct GuardedFetch {
    client: reqwest::Client,
}

impl GuardedFetch {
    pub fn new() -> Result<Self, String> {
        // A client that follows nothing: each hop is judged first.
        let client = crate::outbound_client::client_builder().redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?;
        Ok(Self { client })
    }
}

/// The check resolves the name: off the async threads.
async fn checked(raw: String) -> Result<url::Url, EndpointFetchError> {
    tokio::task::spawn_blocking(move || {
        check_endpoint_url(&raw, &SystemResolver).map(|_| raw).map_err(EndpointFetchError::Refused)
    })
    .await
    .map_err(|e| EndpointFetchError::Refused(e.to_string()))?
    .and_then(|raw| url::Url::parse(&raw).map_err(|_| EndpointFetchError::Refused("The endpoint address is not a valid URL.".into())))
}

#[async_trait]
impl EndpointFetch for GuardedFetch {
    async fn fetch(&self, mut request: EndpointRequest) -> Result<reqwest::Response, EndpointFetchError> {
        let mut target = request.url.clone();
        for _ in 0..=MAX_REDIRECTS {
            let url = checked(target).await?;
            let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|e| EndpointFetchError::Refused(e.to_string()))?;
            let mut hop = self.client.request(method, url.clone());
            for (name, value) in &request.headers {
                hop = hop.header(*name, value);
            }
            if let Some(body) = &request.body {
                hop = hop.body(body.clone());
            }
            let response = hop.send().await.map_err(EndpointFetchError::Failed)?;
            if !response.status().is_redirection() {
                return Ok(response);
            }
            let location = response.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()).filter(|l| !l.is_empty());
            let Some(location) = location else { return Ok(response) };
            let next = url.join(location).map_err(|e| EndpointFetchError::Refused(e.to_string()))?;
            if next.origin() != url.origin() {
                request.headers.retain(|(name, _)| !name.eq_ignore_ascii_case("authorization") && !name.eq_ignore_ascii_case("cookie"));
            }
            target = next.into();
        }
        Err(EndpointFetchError::Refused("The endpoint redirected too many times.".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(url: &str) -> EndpointRequest {
        EndpointRequest { method: "GET", url: url.into(), headers: Vec::new(), body: None }
    }

    #[tokio::test]
    async fn a_link_local_destination_is_refused_before_anything_is_sent() {
        let fetch = GuardedFetch::new().unwrap();
        for url in ["http://169.254.169.254/latest", "http://0.0.0.0:1/", "ftp://example.com/", "http://a:b@127.0.0.1/"] {
            assert!(matches!(fetch.fetch(get(url)).await, Err(EndpointFetchError::Refused(_))), "{url}");
        }
    }
}
