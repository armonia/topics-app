//! `scripts/build-client-publish.ts`: a staged client bundle put into the served
//! folder so that at no instant the folder is not a whole bundle: new assets next
//! to the old ones, then `index.html` swapped by one rename, then the sweep of
//! what no kept generation owns.

use std::collections::HashSet;
use std::io;
use std::path::Path;
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;

use regex::Regex;
use serde::{Deserialize, Serialize};

use super::bundle::{missing_bundle_assets, unreachable_assets};

/// An unreferenced asset younger than this may belong to a build in flight.
pub const SWEEP_MIN_AGE_MS: i64 = 30 * 60_000;
/// How long a replaced generation keeps its assets: a window may still run it.
pub const GENERATION_KEEP_MS: f64 = 3.0 * 24.0 * 3_600_000.0;
/// The disk bound, the served generation included.
pub const GENERATION_KEEP_COUNT: usize = 40;
pub const GENERATIONS_FILE: &str = ".bundle-generations.json";

static ASSET_REF: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?:src|href)="/assets/([^"]+)""#).expect("static pattern"));

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Generation {
    pub published_at: f64,
    /// `None` while it is served.
    pub replaced_at: Option<f64>,
    pub refs: Vec<String>,
    pub assets: Vec<String>,
}

#[derive(Debug, Default, PartialEq)]
pub struct Published {
    /// What is wrong with the published folder, `None` when it is whole.
    pub broken: Option<String>,
    pub swept: usize,
}

/// Every file under `dir`, slash-separated and relative to it, sorted.
fn walk(dir: &Path) -> io::Result<Vec<String>> {
    fn into(dir: &Path, prefix: &str, out: &mut Vec<String>) -> io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let name = format!("{prefix}{}", entry.file_name().to_string_lossy());
            if entry.file_type()?.is_dir() {
                into(&entry.path(), &format!("{name}/"), out)?;
            } else {
                out.push(name);
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    into(dir, "", &mut out)?;
    out.sort();
    Ok(out)
}

fn copy_atomic(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(folder) = to.parent() {
        std::fs::create_dir_all(folder)?;
    }
    let mut tmp = to.as_os_str().to_owned();
    tmp.push(format!(".tmp-{}", std::process::id()));
    std::fs::copy(from, &tmp)?;
    std::fs::rename(&tmp, to)
}

/// The `/assets/*` an index.html references, sorted; empty when there is none.
fn referenced_assets(index: &Path) -> Vec<String> {
    let Ok(raw) = std::fs::read(index) else { return Vec::new() };
    let mut refs: Vec<String> = ASSET_REF.captures_iter(&String::from_utf8_lossy(&raw)).map(|c| c[1].to_owned()).collect();
    refs.sort();
    refs.dedup();
    refs
}

fn read_generations(public: &Path) -> Vec<Generation> {
    let Ok(raw) = std::fs::read(public.join(GENERATIONS_FILE)) else { return Vec::new() };
    let Ok(data) = serde_json::from_slice::<serde_json::Value>(&raw) else { return Vec::new() };
    data["generations"].as_array().into_iter().flatten().filter_map(|g| serde_json::from_value(g.clone()).ok()).collect()
}

/// The served one, then the most recently replaced, minus the ones too old.
fn kept_generations(mut all: Vec<Generation>, now: f64) -> Vec<Generation> {
    let served_last = |g: &Generation| g.replaced_at.unwrap_or(f64::INFINITY);
    all.sort_by(|a, b| served_last(b).total_cmp(&served_last(a)).then(b.published_at.total_cmp(&a.published_at)));
    all.truncate(GENERATION_KEEP_COUNT);
    all.retain(|g| g.replaced_at.is_none_or(|at| now - at < GENERATION_KEEP_MS));
    all
}

fn modified_ms(path: &Path) -> io::Result<f64> {
    let at = std::fs::metadata(path)?.modified()?;
    Ok(at.duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0))
}

/// The generation the folder serves now, for a bundle no publish recorded.
fn served_generation(public: &Path, refs: Vec<String>) -> io::Result<Generation> {
    let assets = public.join("assets");
    let orphans: HashSet<String> = unreachable_assets(&assets, &refs)?.into_iter().collect();
    let files = if assets.exists() { walk(&assets)? } else { Vec::new() };
    Ok(Generation {
        published_at: modified_ms(&public.join("index.html"))?,
        replaced_at: None,
        refs,
        assets: files.into_iter().filter(|f| !orphans.contains(f)).collect(),
    })
}

pub fn publish_bundle(staging: &Path, public: &Path, now: i64) -> io::Result<Published> {
    std::fs::create_dir_all(public)?;
    let index = public.join("index.html");
    let now_f = now as f64;
    let mut generations = read_generations(public);
    // The bundle about to be replaced runs in every window open right now.
    let served = referenced_assets(&index);
    if !served.is_empty() && !generations.iter().any(|g| g.refs == served) {
        generations.push(served_generation(public, served)?);
    }

    // Everything but index.html first: nothing shows until a page points at it.
    for rel in walk(staging)? {
        if rel != "index.html" {
            copy_atomic(&staging.join(&rel), &public.join(&rel))?;
        }
    }
    copy_atomic(&staging.join("index.html"), &index)?;

    let missing = missing_bundle_assets(public);
    if !missing.is_empty() {
        return Ok(Published { broken: Some(missing.into_iter().take(5).collect::<Vec<_>>().join(", ")), swept: 0 });
    }

    let refs = referenced_assets(&index);
    let staged = staging.join("assets");
    let mut next: Vec<Generation> = generations.into_iter().filter(|g| g.refs != refs).collect();
    for g in &mut next {
        g.replaced_at.get_or_insert(now_f);
    }
    next.push(Generation { published_at: now_f, replaced_at: None, refs: refs.clone(), assets: if staged.exists() { walk(&staged)? } else { Vec::new() } });
    let kept = kept_generations(next, now_f);
    let record = serde_json::to_string_pretty(&serde_json::json!({ "generations": kept })).map_err(io::Error::other)?;
    let file = public.join(GENERATIONS_FILE);
    let tmp = public.join(format!("{GENERATIONS_FILE}.tmp-{}", std::process::id()));
    std::fs::write(&tmp, record + "\n")?;
    std::fs::rename(&tmp, &file)?;

    let retained: HashSet<&str> = kept.iter().flat_map(|g| g.assets.iter().map(String::as_str)).collect();
    let assets = public.join("assets");
    let mut swept = 0;
    if assets.exists() {
        for rel in unreachable_assets(&assets, &refs)? {
            if retained.contains(rel.as_str()) {
                continue;
            }
            let full = assets.join(&rel);
            // A file that vanished meanwhile is what the sweep wanted anyway.
            if modified_ms(&full).is_ok_and(|at| now_f - at >= SWEEP_MIN_AGE_MS as f64) && std::fs::remove_file(&full).is_ok() {
                swept += 1;
            }
        }
    }
    Ok(Published { broken: None, swept })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bundle(dir: &Path, name: &str) {
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("assets").join(format!("{name}.js")), "export default 1").unwrap();
        std::fs::write(dir.join("index.html"), format!("<html><script src=\"/assets/{name}.js\"></script></html>\n")).unwrap();
    }

    fn now() -> i64 {
        topics_server_core::js::now_ms()
    }

    #[test]
    fn a_replaced_generation_stays_until_it_is_too_old() {
        let root = crate::integrations::temp_dir("publish-").unwrap();
        let (one, two, three, public) = (root.join("one"), root.join("two"), root.join("three"), root.join("public"));
        bundle(&one, "a");
        bundle(&two, "b");
        bundle(&three, "c");
        assert_eq!(publish_bundle(&one, &public, now()).unwrap(), Published::default());
        assert_eq!(publish_bundle(&two, &public, now()).unwrap(), Published::default());
        assert!(public.join("assets/a.js").exists());
        let later = now() + 4 * 24 * 3_600_000;
        assert_eq!(publish_bundle(&three, &public, later).unwrap().swept, 1);
        // `b` was replaced just now; `a` three days and more ago.
        assert!(public.join("assets/b.js").exists());
        assert!(!public.join("assets/a.js").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_bundle_that_lacks_its_entry_is_reported_and_sweeps_nothing() {
        let root = crate::integrations::temp_dir("publish-").unwrap();
        let (staging, public) = (root.join("staging"), root.join("public"));
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::write(staging.join("index.html"), "<html><script src=\"/assets/gone.js\"></script></html>").unwrap();
        let out = publish_bundle(&staging, &public, now()).unwrap();
        assert_eq!(out.broken.as_deref(), Some("/assets/gone.js"));
        std::fs::remove_dir_all(root).unwrap();
    }
}
