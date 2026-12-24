//! The request as the gate reads it, rebuilt the way Bun's server presents it.

/// Header values by name. Bun joins a repeated header (`; ` for `Cookie`, `, `
/// for the others); a host that picked the first `Host` or `Origin` instead
/// would judge a different request from the one Bun serves.
#[derive(Default, Clone)]
pub struct Headers(Vec<(String, String)>);

/// The headers that carry a credential: `{:?}` prints the name, never the value.
const CREDENTIALS: [&str; 3] = ["authorization", "cookie", "x-topics-delegated-capability"];

impl std::fmt::Debug for Headers {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let shown = self.0.iter().map(|(name, value)| {
            let secret = CREDENTIALS.contains(&name.as_str());
            (name, if secret { "<redacted>" } else { value.as_str() })
        });
        f.write_str("Headers ")?;
        f.debug_list().entries(shown).finish()
    }
}

impl Headers {
    /// Pairs in wire order. Bytes are read as latin-1, as Bun reads them.
    pub fn from_wire<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a [u8])>) -> Self {
        let mut headers = Headers::default();
        for (name, value) in pairs {
            let value: String = value.iter().map(|&b| b as char).collect();
            headers.add(name, &value);
        }
        headers
    }

    pub fn add(&mut self, name: &str, value: &str) {
        let name = name.to_ascii_lowercase();
        let value = value.trim_matches(|c| c == ' ' || c == '\t');
        match self.0.iter_mut().find(|(n, _)| *n == name) {
            Some((n, joined)) => {
                joined.push_str(if n == "cookie" { "; " } else { ", " });
                joined.push_str(value);
            }
            None => self.0.push((name, value.to_string())),
        }
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        self.0
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
    }
}

/// `new URL(req.url).pathname` for a request target off the wire: dot segments
/// resolved (encoded ones too), backslashes turned, the query dropped. The gate
/// must be handed this, never the raw target. `None` for a target that is
/// neither a path nor an absolute URL: refuse the request.
pub fn pathname_of(target: &[u8]) -> Option<String> {
    let target = String::from_utf8_lossy(target);
    let absolute = if target.starts_with('/') {
        url::Url::parse(&format!("http://localhost{target}"))
    } else {
        url::Url::parse(&target)
    }
    .ok()?;
    matches!(absolute.scheme(), "http" | "https" | "ws" | "wss")
        .then(|| absolute.path().to_string())
}
