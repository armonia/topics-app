//! `ports::ci`: the board, the contract, the landing path and the small stores.

use super::*;

impl ci::Contract for ReviewHost {
    fn is_ci_check(&self, cmd: &str) -> bool {
        board_contract::is_ci_evidence_check(cmd)
    }
    fn job_name(&self, cmd: &str) -> Option<String> {
        board_contract::ci_evidence_job_name(cmd).map(str::to_string)
    }
    fn workflow(&self, cmd: &str) -> Option<String> {
        board_contract::ci_evidence_workflow(cmd).map(str::to_string)
    }
}

impl ci::Priority for ReviewHost {
    fn low(&self, argv: &[String]) -> Vec<String> {
        low_priority::low_priority_argv(argv, low_priority::platform(), low_priority::knobs())
    }
}

impl ci::Git for ReviewHost {
    asynk!(fn run<'a, 'b, 'c, 'd, 'e, 'f>(&'z self, cwd: &'a str, args: &'b [&'c str], timeout_ms: u64, env: &'d [(&'e str, &'f str)]) -> ci::GitOutput {
        let cwd = PathBuf::from(cwd);
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let env: Vec<(String, String)> = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        tokio::task::spawn_blocking(move || {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            let out = topics_server_worktrees::api::run_git(&cwd, &args, env, Duration::from_millis(timeout_ms));
            ci::GitOutput { code: i64::from(out.code), stdout: out.stdout, stderr: out.stderr }
        })
        .await
        .unwrap_or_else(|e| ci::GitOutput { code: 1, stdout: String::new(), stderr: e.to_string() })
    });
}

impl ci::Pictures for ReviewHost {
    fn preview_view(&self, files: &[String]) -> Option<String> {
        preview_api::pick_preview_view(files).map(|view| view.as_str().to_string())
    }
    fn is_durable_preview(&self, current: Option<&str>) -> bool {
        evidence_api::is_durable_preview_evidence(self, current, evidence_api::preview_file_exists)
    }
    asynk!(fn related_specs<'a, 'b>(&'z self, cwd: &'a str, touched: &'b [String]) -> Vec<ci::SpecPick> {
        let (cwd, touched) = (PathBuf::from(cwd), touched.to_vec());
        tokio::task::spawn_blocking(move || topics_server_review::api::ci::related_specs(&cwd, &touched)).await.unwrap_or_default()
    });
}

impl ReviewHost {
    /// The columns `routes/tasks-ci-phase.ts` writes with its own SQL.
    pub(super) async fn card_sql(&self, sql: &'static str, values: Vec<Option<String>>) -> ci::Got<()> {
        self.write_card(move |svc| svc.db.execute(sql, rusqlite::params_from_iter(values)).map(drop).map_err(TaskError::from)).await
    }
}

impl ci::Board for ReviewHost {
    asynk!(fn get<'a, 'b>(&'z self, task_id: &'a str, project_id: Option<&'b str>) -> ci::Got<Option<ci::Card>> {
        let (id, project) = (task_id.to_string(), project_id.map(str::to_string));
        let Some(found) = self.read_card(move |svc| svc.get(&id, project.as_deref())).await? else { return Ok(None) };
        let comments = found.comments.iter().map(serde_json::to_value).collect::<Result<_, _>>().map_err(|e| e.to_string())?;
        Ok(Some(ci::Card { task: reshape!(found.task)?, comments }))
    });
    asynk!(fn add_comment<>(&'z self, comment: ci::NewComment) -> ci::Got<()> {
        let args: AddCommentArgs = reshape!(comment)?;
        self.write_card(move |svc| svc.add_comment(&args).map(drop)).await
    });
    asynk!(fn update<>(&'z self, update: ci::TaskUpdate) -> ci::Got<ci::Task> {
        let args: UpdateArgs = reshape!(update)?;
        reshape!(self.write_card(move |svc| svc.update(&args)).await?)
    });
    asynk!(fn set_land_intent<'a, 'b>(&'z self, task_id: &'a str, who: Option<&'b str>, in_ci: bool) -> ci::Got<ci::Task> {
        let (id, who) = (task_id.to_string(), who.map(str::to_string));
        reshape!(self.landing(move |board| records::set_land_intent(board, &id, who.as_deref(), in_ci)).await?)
    });
    asynk!(fn review_decision<'a, 'b, 'c, 'd>(&'z self, task_id: &'a str, decision: &'b str, comment: Option<&'c str>, project_id: &'d str) -> ci::Got<ci::Task> {
        let args = ReviewDecisionArgs {
            task_id: task_id.into(),
            by: "system".into(),
            decision: decision.into(),
            comment: comment.map(str::to_string),
            project_id: Some(project_id.into()),
            ..Default::default()
        };
        reshape!(self.write_card(move |svc| svc.review_decision(&args)).await?)
    });
    asynk!(fn settings<'a>(&'z self, project_id: &'a str) -> ci::Got<ci::BoardSettings> {
        let project = project_id.to_string();
        reshape!(self.read_card(move |svc| svc.get_board_settings(&project)).await?)
    });
    asynk!(fn rules<'a>(&'z self, project_id: &'a str) -> ci::Got<ci::WorkflowRules> {
        let project = project_id.to_string();
        let rules = self.read(move |db| Ok(topics_server_tasks::side::cards::workflow::read_workflow_rules(db, &project))).await?;
        reshape!(rules.map_err(|e| e.to_string())?)
    });
    asynk!(fn create<>(&'z self, task: ci::NewTask) -> ci::Got<ci::Task> {
        let input: CreateTaskInput = reshape!(task)?;
        reshape!(self.write_card(move |svc| svc.create(&input)).await?)
    });
    asynk!(fn merged_into_twin<'a, 'b, 'c, 'd, 'e>(&'z self, project_id: &'a str, text: &'b str, description: &'c str, created_by: &'d str, fingerprint: &'e str) -> ci::Got<bool> {
        let request = dedupe::AutomationCardRequest {
            project_id: project_id.into(),
            text: text.into(),
            description: Some(description.into()),
            created_by: created_by.into(),
            fingerprint: Some(fingerprint.into()),
            ..Default::default()
        };
        self.write_card(move |svc| {
            let verdict = dedupe::gate_automation_card(svc, &request, topics_server_core::js::now_ms(), &dedupe::GateEnv::from_env())?;
            Ok(matches!(verdict, dedupe::AutomationVerdict::Merged { .. }))
        })
        .await
    });
    asynk!(fn set_wait<'a, 'b, 'c>(&'z self, task_id: &'a str, reason: &'b str, since: &'c str) -> ci::Got<()> {
        let sql = "UPDATE tasks SET wait_reason = ?, wait_since = ?, wait_streak = 0 WHERE id = ?";
        self.card_sql(sql, vec![Some(reason.into()), Some(since.into()), Some(task_id.into())]).await
    });
    asynk!(fn clear_wait_and_checks<'a>(&'z self, task_id: &'a str) -> ci::Got<()> {
        let sql = "UPDATE tasks SET wait_reason = NULL, wait_since = NULL, wait_streak = 0, checks_state = NULL, checks_commit = NULL WHERE id = ?";
        self.card_sql(sql, vec![Some(task_id.into())]).await
    });
    asynk!(fn write_ci_after<'a, 'b>(&'z self, task_id: &'a str, mark: Option<&'b str>) -> ci::Got<()> {
        let sql = "UPDATE tasks SET ci_after = ? WHERE id = ?";
        self.card_sql(sql, vec![mark.map(str::to_string), Some(task_id.into())]).await
    });
    asynk!(fn leave_ci_stage<'a>(&'z self, task_id: &'a str) -> ci::Got<()> {
        let sql = "UPDATE tasks SET stage = NULL WHERE id = ? AND stage = 'ci'";
        self.card_sql(sql, vec![Some(task_id.into())]).await
    });
}

impl ci::LandingPath for ReviewHost {
    fn stall_minutes(&self) -> i64 {
        STALL_MINUTES
    }
    asynk!(fn record<'a, 'b>(&'z self, task_id: &'a str, event: &'b str) -> () {
        let (id, event) = (task_id.to_string(), event.to_string());
        if let Err(error) = self.landing(move |board| records::path_mark(board, &id, &event)).await {
            eprintln!("[review] landing path of {task_id}: {error}");
        }
    });
    asynk!(fn stalled<'a>(&'z self, now_ms: i64, queued: &'a [(String, String)]) -> ci::Got<Vec<ci::StalledCard>> {
        let queued = queued.to_vec();
        self.read(move |db| {
            let held = |project: &str, task: &str| queued.iter().any(|(p, t)| p == project && t == task);
            let found = find_stalled_cards(db, now_ms, &held, STALL_MINUTES)?;
            Ok(found.into_iter().map(|c| ci::StalledCard { task_id: c.task_id, project_id: c.project_id, silent_minutes: c.silent_minutes, cause: c.cause }).collect())
        })
        .await
    });
}
