//! Where the merged pull requests of `services/merged-pr-files.ts` and
//! `merged-pr-index.ts` come from: `gh` behind the landing's bounded runner.

use std::path::Path;
use std::sync::Arc;

use topics_server_landing::history::merged_pr_proof::{fetch_merged_pull_requests, PullRequestState};
use topics_server_landing::ports::{timeouts, Command, Runner};
use topics_server_review::api::ci::repo_from_remote;
use topics_server_worktrees::api::{self as wt, MergedByBranch, MergedPrIndex, MergedPull};

use crate::wire::landing::LandingDesk;
use crate::App;

fn slug(repo: &Path) -> Result<String, String> {
    let out = wt::git(repo, &["remote", "get-url", "origin"]);
    if !out.ok() {
        return Err(out.stderr.trim().to_string());
    }
    repo_from_remote(out.stdout.trim()).ok_or_else(|| "origin is not a GitHub repository".to_string())
}

fn desk(app: &App) -> Result<Arc<LandingDesk>, String> {
    app.services.find::<LandingDesk>().ok_or_else(|| "not wired: server-landing::LandingDesk".to_string())
}

pub(crate) fn of_branch(app: &App, repo: &Path, branch: &str) -> Result<Vec<MergedPull>, String> {
    let (desk, slug) = (desk(app)?, slug(repo)?);
    let pulls = fetch_merged_pull_requests(desk.runner().as_ref(), &repo.to_string_lossy(), &slug, branch, timeouts::QUERY)?;
    Ok(pulls
        .into_iter()
        .filter(|pr| pr.state == PullRequestState::Merged)
        .filter_map(|pr| Some(MergedPull { number: pr.number?, merge_commit: pr.merge_commit?, head: pr.head_ref_oid, into_default: pr.into_default == Some(true) }))
        .collect())
}

pub(crate) fn index(app: &App, repo: &Path) -> Result<MergedByBranch, String> {
    let (desk, slug) = (desk(app)?, slug(repo)?);
    let cwd = repo.to_string_lossy().into_owned();
    app.services.get::<MergedPrIndex>().read(&slug, &|argv| {
        let out = desk.runner().run(&Command { argv, cwd: Some(&cwd), timeout: timeouts::QUERY, ..Command::default() });
        (out.code, out.stdout, out.stderr)
    })
}
