//! A branch that also carries commits reachable from other branches. "Foreign"
//! only means that: whether main lacks them is asked by content, and when it
//! does the branch is refused whole, never landed in halves.

use std::collections::HashSet;
use std::path::Path;

use super::patch::normalize_patch;
use super::service::MergePorts;
use super::text::{head, lines, trim};
use super::types::{AutoMergeResult, LandSkipCode};
use crate::ports::{Answer, GitExtra};

/// Past these the question costs too much, and the answer is "could not say".
const FOREIGN_CAP: usize = 200;
const MAIN_FINGERPRINT_CAP: usize = 400;

/// How many commits of the branch are the card's, and the branches that share the others.
pub(super) struct Mixed {
    pub total: i64,
    pub mine: i64,
    pub others: Vec<String>,
}

pub(super) struct Probe<'a> {
    pub ports: &'a MergePorts,
    pub repo: &'a str,
    pub task_id: &'a str,
    pub main: &'a str,
    pub branch: &'a str,
}

impl Probe<'_> {
    fn fingerprint(&self, cwd: &str, sha: &str) -> Answer<Option<String>> {
        let shown = self.ports.git(
            cwd,
            &["show", "--format=", "--no-color", "--no-ext-diff", sha],
        )?;
        Ok(if shown.code == 0 {
            normalize_patch(&shown.stdout)
        } else {
            None
        })
    }

    /// The foreign commits main lacks, first by patch and then by trying them.
    /// `cwd` must be a clean checkout of main that nobody else uses: it is reset
    /// after every try. `None` = git could not say.
    pub fn not_on_main(&self, cwd: &str, mixed: &Mixed) -> Answer<Option<Vec<String>>> {
        let range = format!("{}..{}", self.main, self.branch);
        let all = self
            .ports
            .git(cwd, &["rev-list", "--reverse", "--no-merges", &range])?;
        let mine = if mixed.others.is_empty() {
            self.ports.git(cwd, &["rev-list", "--no-merges", &range])?
        } else {
            // Through stdin: a thousand branches do not fit in an argument list.
            let excluded: String = mixed
                .others
                .iter()
                .map(|other| format!("^{other}\n"))
                .collect();
            self.ports.git.git_with(
                cwd,
                &["rev-list", "--no-merges", &range, "--stdin"],
                GitExtra {
                    stdin: Some(&excluded),
                    ..GitExtra::default()
                },
            )?
        };
        if all.code != 0 || mine.code != 0 {
            return Ok(None);
        }
        let own: HashSet<String> = lines(&mine.stdout).into_iter().collect();
        let foreign: Vec<String> = lines(&all.stdout)
            .into_iter()
            .filter(|sha| !own.contains(sha))
            .collect();
        let Some(oldest) = foreign.first() else {
            return Ok(Some(Vec::new()));
        };
        if foreign.len() > FOREIGN_CAP {
            return Ok(None);
        }
        let on_main = self.gained_by_main(cwd, oldest)?;
        let mut by_patch = 0;
        let mut missing = Vec::new();
        for sha in &foreign {
            if self
                .fingerprint(cwd, sha)?
                .is_some_and(|print| on_main.contains(&print))
            {
                by_patch += 1;
                continue;
            }
            let picked = self
                .ports
                .git(cwd, &["cherry-pick", "-n", "--allow-empty", sha])?;
            let adds_nothing = picked.code == 0
                && self
                    .ports
                    .holds(cwd, &["diff", "--cached", "--quiet", "HEAD"])?;
            let _ = self.ports.git(cwd, &["cherry-pick", "--quit"]);
            let _ = self.ports.git(cwd, &["reset", "--hard", "HEAD"]);
            if !adds_nothing {
                missing.push(sha.clone());
            }
        }
        if missing.is_empty() {
            self.ports.log(&format!(
                "[automerge] {}: {} foreign commit(s) on '{}' are already on '{}' ({by_patch} by patch, {} by content): plain merge",
                self.task_id,
                foreign.len(),
                self.branch,
                self.main,
                foreign.len() - by_patch,
            ));
        }
        Ok(Some(missing))
    }

    /// What main gained since `oldest` left it, as fingerprints.
    fn gained_by_main(&self, cwd: &str, oldest: &str) -> Answer<HashSet<String>> {
        let mut prints = HashSet::new();
        let fork = self.ports.git(cwd, &["merge-base", self.main, oldest])?;
        let fork_sha = trim(&fork.stdout);
        if fork.code != 0 || fork_sha.is_empty() {
            return Ok(prints);
        }
        let since = self.ports.git(
            cwd,
            &[
                "rev-list",
                "--no-merges",
                &format!("{fork_sha}..{}", self.main),
            ],
        )?;
        let shas = if since.code == 0 {
            lines(&since.stdout)
        } else {
            Vec::new()
        };
        if shas.len() <= MAIN_FINGERPRINT_CAP {
            for sha in shas {
                prints.extend(self.fingerprint(cwd, &sha)?);
            }
        }
        Ok(prints)
    }

    /// The same question on a throwaway worktree at `cwd`'s HEAD: the probe resets
    /// its checkout, and `cwd` may hold somebody's uncommitted work.
    pub fn not_on_main_isolated(&self, cwd: &str, mixed: &Mixed) -> Answer<Option<Vec<String>>> {
        let at = self.ports.git(cwd, &["rev-parse", "HEAD"])?;
        let commit = trim(&at.stdout);
        if at.code != 0 || commit.is_empty() {
            return Ok(None);
        }
        let checkouts = self.ports.checkouts.as_ref();
        let scratch = Path::new(&checkouts.scratch_dir("land")?)
            .join(checkouts.scratch_id(&[self.repo])?)
            .to_string_lossy()
            .into_owned();
        checkouts.discard(self.repo, &scratch)?;
        if !self.ports.holds(
            self.repo,
            &["worktree", "add", "--detach", &scratch, commit],
        )? {
            return Ok(None);
        }
        let answer = self.not_on_main(&scratch, mixed);
        checkouts.discard(self.repo, &scratch)?;
        answer
    }

    /// The refusal, naming the commits a half land would have left out; `None`
    /// when every foreign commit is on main already.
    pub fn refusal(
        &self,
        cwd: &str,
        mixed: &Mixed,
        missing: Option<Vec<String>>,
    ) -> Answer<Option<AutoMergeResult>> {
        let which = match missing {
            Some(missing) if missing.is_empty() => return Ok(None),
            None => "git non ha saputo dire se siano già su main".to_owned(), // allow-italian: shown on the card
            Some(missing) => {
                let mut named = Vec::new();
                for sha in missing.iter().take(5) {
                    let shown = self.ports.git(cwd, &["log", "-1", "--format=%h %s", sha])?;
                    let line = trim(&shown.stdout);
                    named.push(if shown.code == 0 && !line.is_empty() {
                        line.to_owned()
                    } else {
                        head(sha, 9)
                    });
                }
                let more = if missing.len() > named.len() {
                    format!(" e altri {}", missing.len() - named.len())
                } else {
                    String::new()
                }; // allow-italian: shown on the card
                format!(
                    "{} non sono su '{}': {}{more}",
                    missing.len(),
                    self.main,
                    named.join(" · ")
                ) // allow-italian: shown on the card
            }
        };
        let (branch, main) = (self.branch, self.main);
        let reason = format!("'{branch}' porta {} commit su {} raggiungibili anche da altri rami, e {which}. Atterrare solo gli altri lascerebbe fuori quel lavoro, che può essere della card stessa: non atterro a metà. Se sono tuoi, rifai la base del ramo su '{main}'; se non lo sono, toglili dal ramo.", mixed.total - mixed.mine, mixed.total); // allow-italian: shown on the card
        Ok(Some(AutoMergeResult::skipped(
            LandSkipCode::ForeignCommits,
            reason,
        )))
    }
}
