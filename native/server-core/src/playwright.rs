//! Playwright's own browsers (`hasPlaywrightBrowsers` of
//! `server/services/machine-capabilities.ts`): they are not on the PATH, so a
//! machine that has them says it with a tool of its own.

use std::path::{Path, PathBuf};

/// Reported when Playwright's own browsers are downloaded.
pub const PLAYWRIGHT_BROWSERS_TOOL: &str = "playwright-browsers";

/// Where Playwright keeps them; `PLAYWRIGHT_BROWSERS_PATH` moves it. `var` reads the
/// environment.
fn cache_dir(var: &dyn Fn(&str) -> Option<PathBuf>, home: &Path) -> PathBuf {
    if let Some(moved) = var("PLAYWRIGHT_BROWSERS_PATH").filter(|p| !p.as_os_str().is_empty() && p.as_os_str() != "0") {
        return moved;
    }
    if cfg!(target_os = "macos") {
        home.join("Library/Caches/ms-playwright")
    } else if cfg!(windows) {
        var("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData/Local")).join("ms-playwright")
    } else {
        var("XDG_CACHE_HOME").filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| home.join(".cache")).join("ms-playwright")
    }
}

/// A Chromium and a WebKit, not one of them.
fn holds_both(dir: &Path) -> bool {
    let Ok(found) = std::fs::read_dir(dir) else { return false };
    let names: Vec<String> = found.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    let numbered = |name: &str, prefix: &str| name.strip_prefix(prefix).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    names.iter().any(|n| numbered(n, "chromium-") || numbered(n, "chromium_headless_shell-")) && names.iter().any(|n| numbered(n, "webkit-"))
}

/// Does Playwright's cache on this machine hold both?
pub fn has_playwright_browsers() -> bool {
    holds_both(&cache_dir(&|name| std::env::var_os(name).map(PathBuf::from), &crate::dirs::home()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn they_are_reported_when_the_cache_holds_a_chromium_and_a_webkit() {
        let cache = std::env::temp_dir().join(format!("ms-playwright-{}", std::process::id()));
        let moved = |name: &str| (name == "PLAYWRIGHT_BROWSERS_PATH").then(|| cache.clone());
        let dir = cache_dir(&moved, Path::new("/home/u"));
        assert_eq!(dir, cache);
        assert!(!holds_both(&dir));
        std::fs::create_dir_all(cache.join("chromium_headless_shell-1200")).unwrap();
        assert!(!holds_both(&dir));
        std::fs::create_dir_all(cache.join("webkit-2200")).unwrap();
        assert!(holds_both(&dir));
        std::fs::remove_dir_all(&cache).unwrap();
        // "0" keeps them inside the package: the usual folder is asked, not a folder named 0.
        assert!(cache_dir(&|name| (name == "PLAYWRIGHT_BROWSERS_PATH").then(|| "0".into()), Path::new("/home/u")).ends_with("ms-playwright"));
    }
}
