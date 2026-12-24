//! `owner/repo` of a GitHub origin (`resolveGithubSlug` of `claude-cloud/node.ts`).

use std::time::Duration;

use crate::host::{Command, Host};

const GITHUB_HOSTS: [&str; 3] = ["github.com", "www.github.com", "ssh.github.com"];

struct Origin {
    host: String,
    slug: String,
    via_ssh: bool,
}

/// scp-like (`git@host:o/r.git`) or URL. The host is compared whole, never as a substring.
fn parse(origin: &str) -> Option<Origin> {
    let raw = origin.trim();
    let scp = regex::Regex::new(r"^(?:[A-Za-z0-9_.-]+@)?([^:/@\s]+):(.+)$").ok()?;
    let (host, path, via_ssh) = match scp.captures(raw).filter(|c| !c[2].starts_with("//")) {
        Some(found) => (found[1].to_string(), found[2].to_string(), true),
        None => {
            let url = reqwest::Url::parse(raw).ok()?;
            if !["https", "http", "ssh", "git+ssh", "git"].contains(&url.scheme()) {
                return None;
            }
            (url.host_str()?.to_string(), url.path().to_string(), matches!(url.scheme(), "ssh" | "git+ssh"))
        }
    };
    let slug = regex::Regex::new(r"(?i)^([^/]+)/([^/]+?)(?:\.git)?/?$").ok()?;
    let found = slug.captures(path.trim_start_matches('/'))?;
    Some(Origin { host: host.to_lowercase(), slug: format!("{}/{}", &found[1], &found[2]), via_ssh })
}

/// The slug, or `None` outside GitHub. An ssh alias counts only if `ssh -G`
/// resolves it there: the name alone proves nothing.
pub async fn github_slug(host: &dyn Host, origin: &str) -> Option<String> {
    let origin = parse(origin)?;
    if GITHUB_HOSTS.contains(&origin.host.as_str()) {
        return Some(origin.slug);
    }
    let alias = &origin.host;
    let plain = !alias.is_empty() && alias.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    if !origin.via_ssh || !plain {
        return None;
    }
    let argv = ["ssh", "-G", "--", alias].map(str::to_string).to_vec();
    let out = host.run(Command { argv, timeout: Duration::from_secs(5), ..Default::default() }).await;
    if out.code != Some(0) {
        return None;
    }
    let resolved = out.stdout.lines().find_map(|l| l.strip_prefix("hostname "))?.trim().to_lowercase();
    GITHUB_HOSTS.contains(&resolved.as_str()).then_some(origin.slug)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_whole_host_counts() {
        for url in ["git@github.com:o/r.git", "https://github.com/o/r", "ssh://git@ssh.github.com:443/o/r.git/"] {
            let origin = parse(url).unwrap();
            assert!(GITHUB_HOSTS.contains(&origin.host.as_str()) && origin.slug == "o/r", "{url}");
        }
        assert_eq!(parse("https://github.com.evil.example/o/r").unwrap().host, "github.com.evil.example");
        assert!(parse("/srv/github.com/o/r").is_none());
        assert!(parse("file:///o/r").is_none());
    }
}
