//! A card that names a pull request (`task-dispatcher-pr-gate.ts`): each pass reads it,
//! and ends the wait when it is over.

use std::collections::HashMap;
use std::rc::Rc;

use serde_json::Value;

use crate::engine::Engine;

impl Engine {
    pub(crate) async fn check_pr_waits(self: &Rc<Self>, project_id: &str) {
        if !self.ports.is_active() {
            return;
        }
        let waiting = match self.ports.pr_waiters(project_id) {
            Ok(waiting) => waiting,
            Err(error) => return self.log_error(&format!("pull request check failed for {project_id}"), &error),
        };
        if waiting.is_empty() {
            return;
        }
        // No checkout or no GitHub origin: nothing can be learned this time, and the card keeps its wait.
        let Some(project) = self.ports.resolve_project(project_id) else { return };
        let mut seen: HashMap<i64, Option<Value>> = HashMap::new();
        for (task_id, pr) in waiting {
            if !seen.contains_key(&pr) {
                let Some(read) = self.ports.read_card_pr(&project.path, pr) else { return };
                let got = match read.await {
                    Ok(Some(snapshot)) => Some(snapshot),
                    Ok(None) => return,
                    Err(error) => {
                        self.log_error(&format!("pull request #{pr} unreadable"), &error);
                        None
                    }
                };
                seen.insert(pr, got);
            }
            let Some(Some(snapshot)) = seen.get(&pr) else { continue };
            // The read awaited: a person may have changed or removed the wait meanwhile.
            let now = self.ports.get(&task_id, None).ok().flatten();
            if now.as_ref().and_then(|found| found["task"]["blockedByPr"].as_i64()) != Some(pr) {
                continue;
            }
            let changed = match snapshot["state"].as_str() {
                Some("OPEN") => self.ports.show_pr_wait(&task_id),
                Some("MERGED") => self.ports.end_pr_wait(&task_id, "merged", None),
                Some(_) => self.ports.end_pr_wait(&task_id, "closed", snapshot["successor"].as_i64()),
                None => self.ports.end_pr_wait(&task_id, "missing", None),
            };
            match changed {
                Ok(Some(task)) => self.emit(&task),
                Ok(None) => {}
                Err(error) => self.log_error(&format!("pull request wait of {task_id}"), &error),
            }
        }
    }
}
