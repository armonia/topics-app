//! The logic `server/boot/dispatcher.ts` puts in the dependencies of the launch
//! and the turn end. The host that implements the ports calls these; the rest
//! of those closures is wiring.

use serde_json::Value;

use crate::ports::PortResult;
use crate::support::js_trim;

/// `TURN_ERROR_PREFIX` of `shared/board-parking.ts`: a sign, not the agent's words.
const TURN_ERROR_PREFIX: &str = "\u{26a0}\u{fe0f}";

/// `getLastAgentText`: the newest assistant prose that is not an error sign, as
/// `(content, message id)`. `messages` are the session's, oldest first.
pub fn last_agent_text(messages: &[Value]) -> Option<(String, String)> {
    messages.iter().rev().filter(|m| m.get("role").and_then(Value::as_str) == Some("assistant")).find_map(|m| {
        let content = m.get("content").and_then(Value::as_str)?;
        let words = js_trim(content);
        if words.is_empty() || words.starts_with(TURN_ERROR_PREFIX) {
            return None;
        }
        Some((content.to_string(), m.get("id").and_then(Value::as_str).unwrap_or("").to_string()))
    })
}

/// What `worktreeHasWork` asks about one worktree.
pub trait WorktreeFacts {
    /// `worktreeRealDirt(absPath)` is not empty; `false` when the folder is gone.
    fn has_real_dirt(&self) -> PortResult<bool>;
    /// The project's checkout, when it is still registered.
    fn repo_path(&self) -> Option<String>;
    /// `branchStatusFromRepo(repoPath, branch) === "unmerged"`.
    fn is_unmerged(&self, repo_path: &str, branch: &str) -> PortResult<bool>;
}

/// `worktreeHasWork`: in doubt the answer is yes. `row` is the worktree's row
/// (`mode`, `branchName`), `None` when it is gone.
pub fn worktree_has_work(row: Option<&Value>, facts: &dyn WorktreeFacts) -> bool {
    let Some(row) = row else { return false };
    if row.get("mode").and_then(Value::as_str) != Some("branch") {
        return false;
    }
    match facts.has_real_dirt() {
        Ok(true) | Err(_) => return true,
        Ok(false) => {}
    }
    let Some(branch) = row.get("branchName").and_then(Value::as_str).filter(|b| !b.is_empty()) else { return false };
    let Some(repo) = facts.repo_path().filter(|r| !r.is_empty()) else { return true };
    facts.is_unmerged(&repo, branch).unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::ports::PortError;

    struct Facts(PortResult<bool>, Option<String>, bool);

    impl WorktreeFacts for Facts {
        fn has_real_dirt(&self) -> PortResult<bool> {
            self.0.clone()
        }
        fn repo_path(&self) -> Option<String> {
            self.1.clone()
        }
        fn is_unmerged(&self, _: &str, _: &str) -> PortResult<bool> {
            Ok(self.2)
        }
    }

    #[test]
    fn an_error_sign_is_skipped_for_the_prose_under_it() {
        let messages = [
            json!({ "id": "1", "role": "assistant", "content": " the work " }),
            json!({ "id": "2", "role": "assistant", "content": "\u{26a0}\u{fe0f} turn cut" }),
            json!({ "id": "3", "role": "user", "content": "hi" }),
        ];
        assert_eq!(last_agent_text(&messages), Some((" the work ".into(), "1".into())));
        assert_eq!(last_agent_text(&[]), None);
    }

    #[test]
    fn a_worktree_that_cannot_be_read_is_kept() {
        let row = json!({ "mode": "branch", "branchName": "topics/a" });
        let repo = Some("/repo".to_string());
        assert!(!worktree_has_work(None, &Facts(Ok(true), None, true)));
        assert!(worktree_has_work(Some(&row), &Facts(Err(PortError::new("git")), repo.clone(), false)));
        assert!(worktree_has_work(Some(&row), &Facts(Ok(false), None, false)));
        assert!(!worktree_has_work(Some(&row), &Facts(Ok(false), repo, false)));
    }
}
