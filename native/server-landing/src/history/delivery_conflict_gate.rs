//! A delivery that does not merge into origin's main goes back to its agent, not
//! into review. Fails open: the land still refuses a branch that does not merge.

use super::text::is_full_sha;
use super::Git;
use crate::auto_merge::generated_baseline_script;
use crate::ports::history::LandText;
use crate::ports::{timeouts, Runner};

/// The message for the agent, or `None` when the branch may go on.
pub fn conflict_refusal_for_branch(runner: &dyn Runner, text: &dyn LandText, repo: &str, branch: &str) -> Option<String> {
    // A fetch that fails compares against the main this machine has: stale, never wrong.
    Git { runner, timeout: timeouts::WRITE }.run(repo, &["fetch", "--quiet", "origin", "main"]);
    let merge = Git::query(runner).run(repo, &["merge-tree", "--write-tree", "--name-only", "origin/main", branch]);
    // A program that could not start answers 1 too: only a tree line is a real conflict.
    if merge.code != 1 || !merge.stdout.get(..40).is_some_and(is_full_sha) {
        return None;
    }
    let files = text.conflicted_files(&merge.stdout);
    // The land regenerates the baselines by itself.
    if !files.is_empty() && files.iter().all(|f| generated_baseline_script(f).is_some()) {
        return None;
    }
    let listed = if files.is_empty() {
        String::new()
    } else {
        let list: Vec<_> = files.iter().map(|f| format!("- {f}")).collect();
        format!(" File in conflitto:\n{}", list.join("\n")) // allow-italian: shown to the agent
    };
    Some(format!("Rifai la base su main e risolvi il conflitto: il ramo consegnato non si unisce a origin/main.{listed}\nEsegui git fetch origin main && git rebase origin/main (mai un merge di main nel ramo), risolvi durante la rebase, git rebase --continue e riconsegna.")) // allow-italian: shown to the agent
}

#[cfg(test)]
mod tests {
    use super::super::fakes::{Scripted, Text};
    use super::*;

    fn ask(code: i32, stdout: &str) -> Option<String> {
        let stdout = stdout.to_owned();
        let runner = Scripted::new(move |args| if args[0] == "fetch" { (1, String::new()) } else { (code, stdout.clone()) });
        conflict_refusal_for_branch(&runner, &Text, "/r", "topics/x")
    }

    #[test]
    fn a_conflict_sends_the_card_back_with_its_files() {
        let tree = "a".repeat(40);
        assert!(ask(1, &format!("{tree}\nsrc/a.ts\n\nCONFLICT")).unwrap().contains("- src/a.ts"));
        assert!(ask(1, &format!("{tree}\nscripts/bloat-baseline.json\nsrc/a.ts\n\nx")).is_some());
        assert!(ask(1, &format!("{tree}\n")).is_some());
    }

    #[test]
    fn baselines_alone_and_no_answer_let_it_through() {
        let tree = "a".repeat(40);
        assert_eq!(ask(1, &format!("{tree}\nscripts/bloat-baseline.json\n\nCONFLICT")), None);
        assert_eq!(ask(0, &tree), None);
        assert_eq!(ask(1, ""), None);
        assert_eq!(ask(128, &tree), None);
    }
}
