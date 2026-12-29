//! A node child past the end of a run: the wait for a silent node, and the
//! follow-up that starts its next run (`subagent-remote-wiring.ts`).

use super::*;

impl State {
    /// The node did not answer about a run. One it says it does not know is over;
    /// silence is not an end: the row stays `running`, up to the ceiling.
    pub(super) async fn unheard(&self, app: &Arc<App>, road: &NodeRoad, row: &SubagentRow, error: &NodeCallError) -> Result<(), String> {
        let (machine_id, run_id) = (row.remote_machine_id.as_deref().unwrap_or_default(), row.remote_run_id.as_deref().unwrap_or_default());
        let name = road.name_of(machine_id);
        if is_run_gone(error) {
            return self.finish(app, row, String::new(), Some(format!("the node {name} no longer has run {run_id}: {error}"))).await.map(|_| ());
        }
        let (id, now) = (row.id.clone(), js::now_ms());
        let since = app.ctx.db.write(move |c| Ok(rows::mark_remote_silent(c, &id, now))).await.map_err(|e| e.to_string())?;
        if now - since >= self.unreachable_give_up_ms {
            let detail = unreachable_detail(&name, now - since, &error.to_string(), run_id);
            self.finish(app, row, String::new(), Some(detail)).await?;
        }
        Ok(())
    }

    // ── A follow-up ─────────────────────────────────────────────────────────

    /// A node run takes no more input, so a follow-up is a NEW run for the same
    /// child, told the earlier mandate again and started from the branch the child
    /// brought home, when there is one.
    pub(super) async fn follow_up(self: Arc<Self>, row: SubagentRow, input: String) -> Result<String, Refusal> {
        let (Some(machine_id), Some(run_id)) = (row.remote_machine_id.clone(), row.remote_run_id.clone()) else {
            return Err((409, "the sub-agent does not run on a node".into()));
        };
        if row.state == "running" {
            return Err((409, "it runs on a paired node and cannot take more input mid-run: wait for its result, or stop it first".into()));
        }
        if let Some(ended) = row.ended_at.as_deref() {
            let verdict = rows::resume_verdict(&row.state, "topics", None, Some(ended), js::now_ms());
            if !verdict.ok {
                return Err((410, format!("it ended more than 24 hours ago ({ended}); spawn a new one to continue")));
            }
        }
        if !lock(&self.following_up).insert(row.id.clone()) {
            return Err((409, "it is already being resumed: its result will arrive by itself".into()));
        }
        struct Done<'a>(&'a State, &'a str);
        impl Drop for Done<'_> {
            fn drop(&mut self) {
                lock(&self.0.following_up).remove(self.1);
            }
        }
        let _done = Done(&self, &row.id);
        let (app, road) = self.road().map_err(|e| (503, e))?;
        let isolated = row.branch.as_deref().is_some_and(|b| b.starts_with(ISOLATED_CHILD_BRANCH_PREFIX));
        // A lost child's work may still sit on the node: bring it home before its card is replaced.
        if let (true, Some(branch)) = (row.state == "lost", row.branch.as_deref().filter(|b| !b.is_empty())) {
            if let (Ok(Some(base_url)), Some(token)) = (road.base_url_of(&machine_id), road.token_of(&machine_id)) {
                let run = Run { base_url: &base_url, token: &token, run_id: &run_id, capability: None };
                if let Err(error) = bring_branch_home(&app, &road, run, &row.cwd, branch, None, isolated).await {
                    eprintln!("[spawn] remote child {}: its earlier work stayed on the node: {error}", row.id);
                }
            }
        }
        let (cwd, branch) = (row.cwd.clone(), row.branch.clone());
        let (earlier, base, (is_git_repo, origin_url)) = off_thread(move || {
            let tip = branch.filter(|b| !b.is_empty()).map(|b| child_git(&cwd, &["rev-parse", "--verify", "-q", &format!("refs/heads/{b}")]));
            let earlier = tip.filter(|t| t.0 == 0).map(|t| t.1.trim().to_string());
            let base = isolated.then(|| origin_base_branch(&cwd)).flatten();
            (earlier, base, git_place(&cwd))
        })
        .await
        .map_err(|e| (500, e))?;
        let isolated_base = match (isolated, &earlier) {
            (false, _) => None,
            (true, Some(_)) => row.branch.clone(),
            (true, None) => base,
        };
        if isolated && isolated_base.is_none() {
            return Err((502, "origin's default branch is unknown in this checkout, so a node has nothing to start from".into()));
        }
        // A run still alive on the node (a child given up while its node was silent) would be handed back as is.
        if let Err(error) = self.cancel(&road, &machine_id, &run_id).await {
            eprintln!("[spawn] remote child {}: {error}", row.id);
        }
        let id = row.id.clone();
        let mandate = app.ctx.db.read(move |c| Ok(rows::remote_mandate_of(c, &id))).await.map_err(|e| (500, e.to_string()))?;
        let mandate = mandate.or_else(|| row.prompt_snippet.clone()).unwrap_or_default();
        let sent = relative_to_checkout(&input, &row.cwd, &dirs::home().to_string_lossy());
        let prompt = format!("{mandate}\n\n---\nThe run above is over. Follow-up from the parent:\n{sent}");
        let mac_only = mac_only_match_of(&input, row.agent_type.as_deref(), false, |text| mac_only_match(text, "").or_else(|| mac_only_word(text)));
        let asked = ChildSpawnInput {
            id: row.id.clone(),
            cwd: row.cwd.clone(),
            prompt: prompt.clone(),
            name: row.name.clone(),
            model: row.model.clone(),
            effort: row.effort.clone(),
            runtime: None,
            mac_only_resource: mac_only.as_ref().map(|m| m.0.to_string()),
            mac_only_word: mac_only.map(|m| m.1),
            machine: Some("node".into()),
            local_place: None,
            isolated_base,
            snapshot_branch: Some(format!("topics-child-{}-next-{}", row.id, js::now_ms())),
            start_from: earlier,
            is_git_repo,
            origin_url,
            max_bundle_bytes: None,
        };
        let launch = Launch { state: self.clone(), app: app.clone(), road: road.clone(), only: None, prefer: Some(machine_id.clone()), parent_session_key: row.parent_session_key.clone(), held: Mutex::default() };
        let (next_machine, next_run, next_branch) = match spawn_remote_child(&launch, &asked).await {
            ChildSpawn::Started { machine_id, run_id, branch } => (machine_id, run_id, branch),
            ChildSpawn::Stayed { reason } | ChildSpawn::Refused { reason } => return Err((502, reason)),
            ChildSpawn::OverCap { reason } => return Err((429, reason)),
        };
        let subagents = app.services.find::<Subagents>().ok_or((500, "not wired: server-subagents::Subagents".to_string()))?;
        if let Err(error) = subagents.revive_remote_child(&row, &next_machine, &next_run, &next_branch, &prompt).await {
            // Nobody would ever read that run.
            self.cancel(&road, &next_machine, &next_run).await.unwrap_or_else(|e| eprintln!("[spawn] remote child {}: {e}", row.id));
            return Err((500, error));
        }
        drop(launch);
        // The child's log goes on under the new run, so the reader's cursor stays good.
        let log = lock(&self.logs).remove(&format!("{machine_id}:{run_id}"));
        if let Some(log) = log {
            log.lock().await.last_at = None;
            lock(&self.logs).insert(format!("{next_machine}:{next_run}"), log);
        }
        Ok(road.name_of(&next_machine))
    }
}

/// What a child on a node was asked, follow-ups and answers appended.
pub(super) async fn remember(app: &Arc<App>, id: &str, mandate: String) {
    let id = id.to_string();
    let written = app.ctx.db.write(move |c| {
        rows::set_remote_mandate(c, &id, &mandate);
        Ok(())
    });
    if let Err(error) = written.await {
        eprintln!("[spawn] the mandate of a node child was not written: {error}");
    }
}

/// The node answered and does not know the run: unlike silence, waiting changes nothing.
fn is_run_gone(error: &NodeCallError) -> bool {
    error.reason() == Some(NodeFailureReason::NotFound) && error.to_string().to_lowercase().contains("run not found")
}

pub(super) fn unreachable_detail(node: &str, silent_ms: i64, error: &str, run_id: &str) -> String {
    let minutes = ((silent_ms as f64 / 60_000.0).round() as i64).max(1);
    format!("the node {node} has not answered for {minutes} min: {error} (run {run_id} may still be there)")
}
