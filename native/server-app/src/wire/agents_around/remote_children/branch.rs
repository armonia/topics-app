//! A node child's branch coming home (`subagent-remote-return.ts`).

use topics_server_agents_around::agents::subagent_bundle::adopt_carried_branch;

use super::*;

/// The bundle of the run. `None`: the child committed nothing. `empty_ok`: a run with no
/// commit past its fork is nothing to bring, not a bundle that is missing.
pub(super) async fn fetch_branch(road: &NodeRoad, run: Run<'_>, publish: bool, empty_ok: bool) -> Result<Option<Vec<u8>>, String> {
    match road.client().fetch_bundle(run).await {
        Ok(BundleResult::Bytes(bytes)) => Ok(Some(bytes)),
        // The node knows the base it forked from and counts no commit past it.
        Ok(BundleResult::Empty { base_sha: Some(_) }) if publish || empty_ok => Ok(None),
        Ok(BundleResult::Empty { .. }) => Err("the node answered with no branch bundle".into()),
        Err(error) => Err(format!("the bundle did not arrive from the node: {error}")),
    }
}

/// `settleRemoteChildBranch`: the bundle of the run becomes an ordinary branch of the
/// parent's checkout, published on origin for an isolated child. The node delivers under
/// a name of its own.
pub(super) async fn plant_branch(app: &Arc<App>, repo: &str, branch: &str, delivered: Option<&str>, publish: bool, bytes: Vec<u8>) -> Result<(), String> {
    let source = delivered.filter(|d| !d.is_empty()).unwrap_or(branch).to_string();
    let (git, repo, branch) = (snapshot_git(app), repo.to_string(), branch.to_string());
    off_thread(move || {
        // The node forked from origin as it is now: this checkout may not hold that base yet.
        if publish {
            child_git(&repo, &["fetch", "--no-tags", "origin"]);
        }
        trees::plant_carried_branch(&git.0, Path::new(&repo), &branch, &bytes, &source).map_err(|reason| format!("branchBundle: {reason}"))?;
        adopt_carried_branch(&git, &repo, &branch)?;
        if publish {
            let (code, _, stderr) = child_git(&repo, &["push", "origin", &format!("refs/heads/{branch}:refs/heads/{branch}")]);
            if code != 0 {
                return Err(format!("branch {branch} is here but not published on origin: {}", stderr.trim()));
            }
        }
        Ok(())
    })
    .await?
}

/// Is the child still at work on this very run?
pub(super) async fn still_running(app: &Arc<App>, id: &str, run_id: &str) -> Result<bool, String> {
    let id = id.to_string();
    let now = app.ctx.db.read(move |c| Ok(rows::get_subagent(c, &id).map(|r| (r.state, r.remote_run_id)))).await.map_err(|e| e.to_string())?;
    Ok(now.is_some_and(|(state, run)| state == "running" && run.as_deref() == Some(run_id)))
}
