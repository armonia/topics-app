//! The conflict step's doors to this server.

use serde_json::Value;
use topics_server_core::js;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_landing::auto_merge::run_repo_script;
use topics_server_landing::ports::history::LandText;
use topics_server_landing::ports::{Checkouts, ConflictHost, ConflictPulls, Runner, StepMark};
use topics_server_shared::services::red_bounce::MAX_AUTO_BOUNCES;
use topics_server_tasks::step_log;

use super::super::super::review::bounces_of;
use super::Host;

impl ConflictHost for Host {
    fn runner(&self) -> &dyn Runner {
        self.signing.as_ref()
    }
    fn conflicted_files(&self, stdout: &str) -> Vec<String> {
        self.desk().map(|desk| desk.host.conflicted_files(stdout)).unwrap_or_default()
    }
    fn realign_dir(&self) -> Result<String, String> {
        let dir = self.desk()?.host.scratch_dir("realign").map_err(|t| t.0)?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir)
    }
    fn regenerate_manifest(&self, cwd: &str) -> bool {
        let made = self.desk().and_then(|desk| run_repo_script(desk.runner().as_ref(), &desk.host, cwd, &["scripts/gen-migrations-manifest.ts"]).map_err(|t| t.0));
        match made {
            Ok(out) if out.code == 0 => true,
            Ok(out) => {
                eprintln!("[conflict] the migrations list was not regenerated: {}", out.stderr.trim());
                false
            }
            Err(error) => {
                eprintln!("[conflict] the migrations list was not regenerated: {error}");
                false
            }
        }
    }
    fn switch_branch(&self, task_id: &str, branch: &str) -> Result<bool, String> {
        self.desk()?.switch_task_branch(task_id, branch)
    }
    /// `isNodeCard`: the card's agent lives on a paired computer. An unreadable
    /// store reads as no, as in Bun.
    fn on_node(&self, card: &Value) -> bool {
        let Some(machine) = card["machineId"].as_str().filter(|m| !m.is_empty()) else { return false };
        let url = self.read(|db| db.query_row("SELECT base_url FROM machines WHERE id = ?", [machine], |r| r.get::<_, Option<String>>(0)).optional());
        url.is_ok_and(|url| url.flatten().is_some_and(|url| !url.is_empty()))
    }
    fn set_delivery_branch(&self, task_id: &str, branch: &str) -> Result<(), String> {
        let (id, branch) = (task_id.to_string(), branch.to_string());
        self.change(move |svc| svc.set_delivery_branch(&id, &branch))
    }
    fn mark(&self, task_id: &str, mark: StepMark<'_>) -> Result<bool, String> {
        let (id, at) = (task_id.to_string(), js::iso_time(js::now_ms()));
        let owned = |text: Option<&str>| text.map(str::to_string);
        match mark {
            StepMark::Log { step, quote, owner } => {
                let (step, quote, owner) = (step.to_string(), quote.to_string(), owned(owner));
                self.change(move |svc| Ok(step_log::write(svc.db, &id, &step, Some(&quote), owner.as_deref(), &at).map(|()| true)?))
            }
            StepMark::ConflictForPerson(commit) => {
                let commit = owned(commit);
                self.change(move |svc| Ok(step_log::mark_conflict_for_person(svc.db, &id, commit.as_deref(), &at)?))
            }
            StepMark::PersonLook(commit) => {
                let commit = owned(commit);
                self.change(move |svc| Ok(step_log::mark_person_look(svc.db, &id, commit.as_deref(), &at)?))
            }
            StepMark::ConflictByAi => self.change(move |svc| Ok(step_log::mark_conflict_resolved_by_ai(svc.db, &id, &at).map(|()| true)?)),
            StepMark::ReviewOk(commit) => {
                let commit = commit.to_string();
                self.change(move |svc| Ok(step_log::set_review_ok(svc.db, &id, &commit, &at).map(|()| true)?))
            }
        }
    }
    fn pulls(&self) -> Result<Box<dyn ConflictPulls + '_>, String> {
        Ok(Box::new(self.desk()?.host.github()))
    }
    fn red_rounds_spent(&self, comments: &[Value]) -> bool {
        usize::try_from(bounces_of(comments)).is_ok_and(|done| done >= MAX_AUTO_BOUNCES)
    }
}
