//! What a card's origin and words mean for the cloud: the GitHub repository, the
//! companion repositories it cites, the model it asks for.

use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;

use super::api::CloudSource;
use super::commands::{Command, Commands};
use super::js;

/// The newest served id of a Claude family («opus», «sonnet», «haiku»), from
/// the live catalog the caller keeps.
pub trait ModelCatalog: Send + Sync {
    fn newest(&self, family: &str) -> String;
}

impl<F: Fn(&str) -> String + Send + Sync> ModelCatalog for F {
    fn newest(&self, family: &str) -> String {
        self(family)
    }
}

/// «claude-code:sonnet», «sonnet», «claude-sonnet-5-6» → full id; a non-Claude
/// model → the newest Opus.
pub fn cloud_model_for(selection: Option<&str>, models: &dyn ModelCatalog) -> String {
    let last = selection.unwrap_or_default().rsplit(':').next().unwrap_or_default();
    let raw = js::trim(last).to_lowercase();
    match raw.as_str() {
        "opus" | "sonnet" | "haiku" => models.newest(&raw),
        _ if raw.starts_with("claude-") => raw,
        _ => models.newest("opus"),
    }
}

/// The repositories of `configured` (comma separated «owner/repo», from
/// `TOPICS_CLOUD_COMPANION_REPOS`) that the text cites, by slug or by their
/// checkout under `~/.claude/<name>`.
pub fn companion_sources(text: &str, own_repo: Option<&str>, configured: &str) -> Vec<CloudSource> {
    let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    let valid = |r: &str| r.split_once('/').filter(|(o, n)| !o.is_empty() && !n.is_empty() && o.chars().all(word) && n.chars().all(word)).map(|(_, n)| n.to_owned());
    let text = text.to_ascii_lowercase();
    let cites = |needle: &str| {
        let needle = needle.to_ascii_lowercase();
        // The needle ends where the name ends: «acme/tool» is not cited by «acme/tool-kit».
        text.match_indices(&needle).any(|(at, hit)| !text.get(at + hit.len()..).and_then(|rest| rest.chars().next()).is_some_and(word))
    };
    configured
        .split(',')
        .map(js::trim)
        .filter_map(|repo| valid(repo).map(|name| (repo, name)))
        .filter(|(repo, _)| !own_repo.is_some_and(|own| own.eq_ignore_ascii_case(repo)))
        .filter(|(repo, name)| cites(repo) || cites(&format!(".claude/{name}")))
        .map(|(repo, _)| CloudSource { repo: repo.to_owned(), revision: "main".into() })
        .collect()
}

/// Compared whole, never as a substring: notgithub.com is another host.
fn is_github(host: &str) -> bool {
    matches!(host, "github.com" | "www.github.com" | "ssh.github.com")
}

/// An ssh alias («github.com-work») is GitHub only if the ssh configuration takes
/// it there: `ssh -G` resolves without connecting.
async fn alias_is_github(alias: &str, commands: &dyn Commands) -> bool {
    if alias.is_empty() || !alias.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
        return false;
    }
    let r = commands.run(Command::new(&["ssh", "-G", "--", alias], Duration::from_secs(5))).await;
    r.code == Some(0)
        && r.stdout
            .lines()
            .find_map(|l| l.strip_prefix("hostname ").filter(|h| !h.is_empty() && !h.contains(char::is_whitespace)))
            .is_some_and(|h| is_github(&h.to_lowercase()))
}

struct Origin {
    host: String,
    slug: String,
    via_ssh: bool,
}

fn parse_origin(origin_url: &str) -> Option<Origin> {
    static SCP: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^(?:[A-Za-z0-9_.-]+@)?([^:/@\s]+):(.+)$").ok());
    static PATH: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^([^/]+)/([^/]+?)(?i:\.git)?/?$").ok());
    let raw = js::trim(origin_url);
    let scp = SCP.as_ref()?.captures(raw).and_then(|c| Some((c.get(1)?.as_str(), c.get(2)?.as_str()))).filter(|(_, path)| !path.starts_with("//"));
    let (host, path, via_ssh) = match scp {
        Some((host, path)) => (host.to_owned(), path.to_owned(), true),
        None => {
            let u = url::Url::parse(raw).ok()?;
            if !["https", "http", "ssh", "git+ssh", "git"].contains(&u.scheme()) {
                return None;
            }
            (u.host_str().unwrap_or_default().to_owned(), u.path().to_owned(), u.scheme().ends_with("ssh"))
        }
    };
    let m = PATH.as_ref()?.captures(path.trim_start_matches('/'))?;
    Some(Origin { host: host.to_lowercase(), slug: format!("{}/{}", m.get(1)?.as_str(), m.get(2)?.as_str()), via_ssh })
}

/// «git@github.com:o/r.git», «https://github.com/o/r», an ssh alias of GitHub →
/// «o/r». Any other host → `None`.
pub async fn resolve_github_slug(origin_url: &str, commands: &dyn Commands) -> Option<String> {
    let o = parse_origin(origin_url)?;
    (is_github(&o.host) || (o.via_ssh && alias_is_github(&o.host, commands).await)).then_some(o.slug)
}
