//! `server/lib/playwright-loader.ts`: makes `playwright-core` available under the
//! app data folder, installing it on first use. Importing the package is a
//! JavaScript act: the caller gets the entry file and loads it where it runs.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;

use super::run_with_timeout;

pub const PLAYWRIGHT_CORE_VERSION: &str = "1.60.0";
/// Registry integrity hash, as `bun.lock` records it.
pub const PLAYWRIGHT_CORE_INTEGRITY: &str = "sha512-9bW6zvX/m0lEbgTKJ6YppOKx8H3VOPBMOCFh2irXFOT4BbHgrx5hPjwJYLT40Lu+4qtD36qKc/Hn56StUW57IA==";
pub const PLAYWRIGHT_INSTALL_TIMEOUT_MS: u64 = 120_000;

/// `(package.json, bun.lock)` written into the deps folder: pinned and verified.
pub fn browser_deps_manifest() -> (String, String) {
    let v = PLAYWRIGHT_CORE_VERSION;
    let package = format!(r#"{{"name":"topics-browser-deps","private":true,"dependencies":{{"playwright-core":"{v}"}}}}"#);
    let lock = format!(
        r#"{{
  "lockfileVersion": 1,
  "workspaces": {{
    "": {{
      "name": "topics-browser-deps",
      "dependencies": {{
        "playwright-core": "{v}",
      }},
    }},
  }},
  "packages": {{
    "playwright-core": ["playwright-core@{v}", "", {{ "bin": {{ "playwright-core": "cli.js" }} }}, "{PLAYWRIGHT_CORE_INTEGRITY}"],
  }}
}}
"#
    );
    (package, lock)
}

/// The "." export of the package's own manifest.
fn entry_from_manifest(pkg: &Value) -> Option<&str> {
    let dot = match pkg.get("exports") {
        Some(Value::Object(map)) => map.get("."),
        Some(Value::Array(_)) | Some(Value::Null) | None => None,
        other => other,
    };
    match dot {
        Some(Value::String(s)) => return Some(s),
        Some(Value::Object(by_condition)) => {
            let picked = ["import", "default", "require"].iter().find_map(|k| by_condition.get(*k).filter(|v| !v.is_null()));
            if let Some(Value::String(s)) = picked {
                return Some(s);
            }
        }
        _ => {}
    }
    pkg.get("main").and_then(Value::as_str)
}

/// Entry file of the installed copy, when it is there.
pub fn installed_entry(deps_dir: &Path) -> Option<PathBuf> {
    let pkg_dir = deps_dir.join("node_modules").join("playwright-core");
    let manifest: Value = serde_json::from_str(&std::fs::read_to_string(pkg_dir.join("package.json")).ok()?).ok()?;
    let relative = entry_from_manifest(&manifest).filter(|r| !r.is_empty())?;
    let full = pkg_dir.join(relative.trim_start_matches("./"));
    full.exists().then_some(full)
}

/// Runs the install with `bun` (the one given, then the one on `PATH`); the exit code.
pub fn install_with_bun(bun: &Path, dir: &Path) -> i32 {
    for (program, be_bun) in [(bun.to_path_buf(), true), (PathBuf::from("bun"), false)] {
        let mut command = Command::new(program);
        command.args(["install", "--frozen-lockfile"]).current_dir(dir);
        if be_bun {
            command.env("BUN_BE_BUN", "1");
        }
        if let Ok((status, _)) = run_with_timeout(&mut command, Duration::from_millis(PLAYWRIGHT_INSTALL_TIMEOUT_MS), false) {
            if status.success() {
                return 0;
            }
        }
    }
    1
}

/// Single-flight: callers wait for the install in progress; a failure is retried.
#[derive(Default)]
pub struct PlaywrightLoader {
    installing: Mutex<()>,
}

impl PlaywrightLoader {
    pub fn installed_or_install(&self, deps_dir: &Path, install: &dyn Fn(&Path) -> i32, log: &dyn Fn(String)) -> Result<PathBuf, String> {
        let _turn = self.installing.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = installed_entry(deps_dir) {
            return Ok(entry);
        }
        let (package, lock) = browser_deps_manifest();
        std::fs::create_dir_all(deps_dir)
            .and_then(|()| std::fs::write(deps_dir.join("package.json"), package))
            .and_then(|()| std::fs::write(deps_dir.join("bun.lock"), lock))
            .map_err(|e| e.to_string())?;
        log(format!("playwright-core not resolvable, installing into {}", deps_dir.display()));
        let code = install(deps_dir);
        installed_entry(deps_dir).filter(|_| code == 0).ok_or_else(|| {
            format!("playwright-core is missing and the automatic install failed (exit {code}, dir {})", deps_dir.display())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn installs_once_and_retries_after_a_failure() {
        let dir = std::env::temp_dir().join(format!("agents-around-pw-{}", std::process::id()));
        let loader = PlaywrightLoader::default();
        let calls = Cell::new(0);
        let fail = |_: &Path| {
            calls.set(calls.get() + 1);
            7
        };
        let error = loader.installed_or_install(&dir, &fail, &|_| {}).unwrap_err();
        assert!(error.contains("(exit 7, dir "), "{error}");
        let ok = |d: &Path| {
            calls.set(calls.get() + 1);
            let pkg = d.join("node_modules/playwright-core");
            std::fs::create_dir_all(&pkg).unwrap();
            std::fs::write(pkg.join("index.mjs"), "").unwrap();
            std::fs::write(pkg.join("package.json"), r#"{"exports":{".":{"import":"./index.mjs"}}}"#).unwrap();
            0
        };
        assert!(loader.installed_or_install(&dir, &ok, &|_| {}).is_ok());
        assert!(loader.installed_or_install(&dir, &fail, &|_| {}).is_ok());
        assert_eq!(calls.get(), 2);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
