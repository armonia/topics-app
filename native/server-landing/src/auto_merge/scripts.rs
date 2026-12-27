//! The scripts of the repository being landed, run with its own package manager.

use std::sync::Arc;
use std::time::Duration;

use super::gates::run_static_gates;
use super::StaticGateVerdict;
use crate::ports::{Answer, Command, Output, ProjectTools, RepoScripts, Runner};

const BUILD_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Files nobody writes by hand, and the script that owns each one: a conflict in
/// them alone is settled by recording them again.
const GENERATED_BASELINES: [(&str, &str); 3] = [
    ("scripts/bloat-baseline.json", "scripts/check-bloat.ts"),
    (
        "scripts/identifier-language-baseline.json",
        "scripts/check-identifier-language.ts",
    ),
    (
        "scripts/comment-language-baseline.json",
        "scripts/check-comment-language.ts",
    ),
];

const MANIFEST_SCRIPT: &str = "scripts/gen-migrations-manifest.ts";

pub fn generated_baseline_script(file: &str) -> Option<&'static str> {
    GENERATED_BASELINES
        .iter()
        .find(|(name, _)| *name == file)
        .map(|(_, script)| *script)
}

/// A script of `cwd`; a missing package manager is a failure that names it.
pub fn run_repo_script(
    runner: &dyn Runner,
    tools: &dyn ProjectTools,
    cwd: &str,
    args: &[&str],
) -> Answer<Output> {
    if let Some(missing) = tools.missing_package_manager(cwd)? {
        return Ok(Output {
            code: 1,
            stdout: String::new(),
            stderr: missing,
        });
    }
    let argv = tools.run_script_argv(cwd, args)?;
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    Ok(runner.run(&Command {
        argv: &argv,
        cwd: Some(cwd),
        timeout: BUILD_TIMEOUT,
        ..Command::default()
    }))
}

/// What the server runs when nothing is injected.
pub struct ProjectScripts {
    pub runner: Arc<dyn Runner>,
    pub tools: Arc<dyn ProjectTools>,
}

impl ProjectScripts {
    fn run(&self, cwd: &str, args: &[&str]) -> Answer<Output> {
        run_repo_script(self.runner.as_ref(), self.tools.as_ref(), cwd, args)
    }
}

impl RepoScripts for ProjectScripts {
    fn build_client(&self, cwd: &str) -> Answer<Output> {
        self.run(cwd, &["build:client"])
    }

    fn regenerate_baseline(&self, cwd: &str, file: &str) -> Answer<Output> {
        match generated_baseline_script(file) {
            Some(script) => self.run(cwd, &[script, "--update-baseline"]),
            None => Ok(Output {
                code: 1,
                stdout: String::new(),
                stderr: format!("{file}: not a generated baseline"),
            }),
        }
    }

    fn regenerate_manifest(&self, cwd: &str) -> Answer<Output> {
        self.run(cwd, &[MANIFEST_SCRIPT])
    }

    fn static_gates(&self, cwd: &str) -> Answer<Option<StaticGateVerdict>> {
        run_static_gates(cwd, &|cwd, args| self.run(cwd, args), &|cwd| {
            self.tools.install_dependencies(cwd)
        })
    }

    fn verify_bundle(&self, public_dir: &str) -> Answer<Option<String>> {
        self.tools.bundle_breakage(public_dir)
    }
}
