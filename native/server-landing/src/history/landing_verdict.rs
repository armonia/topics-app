//! The branch of a closed card: inside main, superseded, outside, or "cannot
//! tell". Ancestry lies twice (a land copies commits, and somebody else may have
//! redone the work), so the proofs are about content.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;

use super::text::{head, length, lines, trim, words};
use super::{path_text, with_files, Git, TempDir};
use crate::ports::history::RepoReads;

/// Below this a line (`});`, a hook call) is on main in any case.
pub const DISTINCTIVE_LINE_MIN: usize = 60;
/// Below this the sample cannot carry a verdict.
pub const LINES_MIN: usize = 3;
/// Not 1: work lands and THEN evolves.
pub const THRESHOLD_INSIDE: f64 = 0.75;
const COMMITS_MAX: usize = 50;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LandingOutcome {
    /// The content is on main, however it got there.
    Inside,
    /// Main redid the same ground after the branch.
    Superseded,
    /// Neither: the only one that is a debt.
    Outside,
    Undecidable,
}

/// The commit of main that redid the branch's files after it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SupersedingCommit {
    pub sha: String,
    pub date: String,
    pub subject: String,
    pub files_touched: usize,
}

/// Fingerprint lines looked for on main, and how many are there.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LineCount {
    pub searched: usize,
    pub present: usize,
}

impl LineCount {
    fn passes(self) -> bool {
        self.searched >= LINES_MIN && self.present as f64 / self.searched as f64 >= THRESHOLD_INSIDE
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LandingVerdict {
    pub outcome: LandingOutcome,
    /// One line, ready to print next to the verdict.
    pub reason: String,
    pub lines: LineCount,
    /// Source files the branch touches, generated noise left out.
    pub files: Vec<String>,
    /// Of those, the ones main does not have at all.
    pub missing_on_main: Vec<String>,
    pub superseded_by: Option<SupersedingCommit>,
    /// Commits of main on those files after the branch.
    pub commits_after: usize,
}

impl LandingVerdict {
    fn bare(outcome: LandingOutcome, reason: impl Into<String>) -> Self {
        Self {
            outcome,
            reason: reason.into(),
            lines: LineCount::default(),
            files: vec![],
            missing_on_main: vec![],
            superseded_by: None,
            commits_after: 0,
        }
    }
}

/// Every long line of `main_ref`, so asking for one costs no `git grep`.
pub type MainLines = HashSet<String>;

pub fn main_line_index(git: Git<'_>, repo: &str, main_ref: &str) -> MainLines {
    let out = git.run(repo, &["grep", "-h", "-I", "-e", "", main_ref]);
    if out.code != 0 {
        return MainLines::new();
    }
    out.stdout
        .split('\n')
        .map(trim)
        .filter(|l| length(l) >= DISTINCTIVE_LINE_MIN)
        .map(str::to_owned)
        .collect()
}

pub fn is_distinctive_line(line: &str) -> bool {
    let line = trim(line);
    length(line) >= DISTINCTIVE_LINE_MIN && line.bytes().any(|b| b.is_ascii_alphanumeric())
}

/// Comments and imports: rewritten without the work changing.
#[allow(clippy::expect_used)]
static FRAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?://|/\*|\*|#|<!--|import\s|export\s+\*\s+from)").expect("constant pattern")
});

pub fn is_substance_line(line: &str) -> bool {
    is_distinctive_line(line) && !FRAME.is_match(trim(line))
}

#[derive(Default)]
struct Diff {
    files: Vec<String>,
    /// Every added line of those files.
    added: Vec<String>,
    /// Files touched BEFORE the noise filter: "only a lock" is not "nothing at all".
    raw_touched: usize,
}

fn collect_diff(git: Git<'_>, repos: &dyn RepoReads, repo: &str, commits: &[String]) -> Diff {
    let mut added: Vec<(String, Vec<String>)> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for sha in commits.iter().take(COMMITS_MAX) {
        let out = git.run(
            repo,
            &["show", "--format=", "--unified=0", "--no-color", "-M", sha],
        );
        if out.code != 0 {
            continue;
        }
        let mut current: Option<usize> = None;
        for line in out.stdout.split('\n') {
            if let Some(path) = line.strip_prefix("+++ ") {
                let path = trim(path);
                let name = path.strip_prefix("b/").unwrap_or(path);
                current = (path != "/dev/null" && !name.is_empty()).then(|| {
                    *at.entry(name.to_owned()).or_insert_with(|| {
                        added.push((name.to_owned(), vec![]));
                        added.len() - 1
                    })
                });
                continue;
            }
            // Headers have the space: an added `++i;` shows as `+++i;`.
            if line.starts_with("--- ") || line.starts_with("@@") {
                continue;
            }
            if let (Some(text), Some((_, rows))) = (
                line.strip_prefix('+'),
                current.and_then(|i| added.get_mut(i)),
            ) {
                rows.push(text.to_owned());
            }
        }
    }
    let touched: Vec<String> = added.iter().map(|(name, _)| name.clone()).collect();
    let files = repos.unique_source_files(&touched);
    let own: HashSet<&String> = files.iter().collect();
    let added = added
        .into_iter()
        .filter(|(name, _)| own.contains(name))
        .flat_map(|(_, rows)| rows)
        .collect();
    Diff {
        added,
        raw_touched: touched.len(),
        files,
    }
}

fn files_on_main(git: Git<'_>, repo: &str, main_ref: &str, files: &[String]) -> HashSet<String> {
    let out = git.run(
        repo,
        &with_files(&["ls-tree", "-r", "--name-only", main_ref, "--"], files),
    );
    if out.code != 0 {
        return files.iter().cloned().collect(); // cannot tell: none is declared missing
    }
    lines(&out.stdout).map(str::to_owned).collect()
}

fn last_touch(git: Git<'_>, repo: &str, main_ref: &str, file: &str) -> Option<SupersedingCommit> {
    let out = git.run(
        repo,
        &[
            "log",
            main_ref,
            "-1",
            "--format=%H%x09%cI%x09%s",
            "--",
            file,
        ],
    );
    if out.code != 0 {
        return None;
    }
    let mut fields = trim(out.stdout.split('\n').next()?).splitn(3, '\t');
    let (sha, date) = (fields.next()?, fields.next()?);
    (!sha.is_empty() && !date.is_empty()).then(|| SupersedingCommit {
        sha: sha.into(),
        date: date.into(),
        subject: fields.next().unwrap_or("").into(),
        files_touched: 1,
    })
}

/// `localeCompare` on two ISO dates: only the sign of the zone sorts unlike ASCII.
fn compare_dates(a: &str, b: &str) -> Ordering {
    let rank = |c: char| if c == '+' { '.' } else { c };
    a.chars().map(rank).cmp(b.chars().map(rank))
}

/// The commit of main that took the branch's place, if EVERY file was changed
/// there afterwards. The one touching most files wins, then the newest.
///
/// Dates are compared as text, as Bun does: two time zones can invert them.
fn find_superseding(
    git: Git<'_>,
    repo: &str,
    main_ref: &str,
    files: &[String],
    existing: &HashSet<String>,
    after: &str,
) -> Option<SupersedingCommit> {
    let mut found: Vec<SupersedingCommit> = Vec::new();
    for file in files {
        if !existing.contains(file) {
            return None;
        }
        let touch = last_touch(git, repo, main_ref, file).filter(|t| t.date.as_str() > after)?;
        match found.iter_mut().find(|c| c.sha == touch.sha) {
            Some(known) => known.files_touched += 1,
            None => found.push(touch),
        }
    }
    found.sort_by(|a, b| {
        b.files_touched
            .cmp(&a.files_touched)
            .then_with(|| compare_dates(&b.date, &a.date))
    });
    found.into_iter().next()
}

fn commits_of_main_after(
    git: Git<'_>,
    repo: &str,
    main_ref: &str,
    files: &[String],
    after: &str,
) -> usize {
    if files.is_empty() {
        return 0;
    }
    let out = git.run(
        repo,
        &with_files(&["log", main_ref, "--format=%cI", "--"], files),
    );
    if out.code == 0 {
        lines(&out.stdout).filter(|date| *date > after).count()
    } else {
        0
    }
}

/// The date of the newest own commit.
fn date_of_branch(git: Git<'_>, repo: &str, own: &[String]) -> Option<String> {
    let dates = own.iter().take(COMMITS_MAX).filter_map(|sha| {
        let out = git.run(repo, &["log", "-1", "--format=%cI", sha]);
        (out.code == 0)
            .then(|| trim(&out.stdout).to_owned())
            .filter(|d| !d.is_empty())
    });
    dates.max()
}

/// Looked for on the WHOLE tree: a landed line may have moved to another file.
fn count_present(added: &[String], index: &MainLines, counts: fn(&str) -> bool) -> LineCount {
    let marks: HashSet<&str> = added
        .iter()
        .map(|l| trim(l))
        .filter(|l| counts(l))
        .collect();
    LineCount {
        searched: marks.len(),
        present: marks.iter().filter(|m| index.contains(**m)).count(),
    }
}

/// Is the content of `range` already in the tree of `main_ref`: its diff applies in
/// REVERSE there. Not `git cherry`: a land adapts the patch, so its id changes.
/// The index is a temporary one, so the state of the checkout does not matter.
/// `None`: git could not say, never "it is not there".
pub fn content_already_in_tree(
    git: Git<'_>,
    repo: &str,
    range: &str,
    main_ref: &str,
) -> Option<bool> {
    let diff = git.run(repo, &["diff", "--no-color", range]);
    if diff.code != 0 {
        return None;
    }
    if trim(&diff.stdout).is_empty() {
        return Some(true);
    }
    let dir = TempDir::new("landing-verdict-").ok()?;
    let (patch, index) = (dir.join("range.patch"), path_text(&dir.join("index")));
    std::fs::write(&patch, &diff.stdout).ok()?;
    let env = [("GIT_INDEX_FILE", index.as_str())];
    if git.with(repo, &["read-tree", main_ref], &env, None).code != 0 {
        return None;
    }
    let check = git.with(
        repo,
        &[
            "apply",
            "--cached",
            "--reverse",
            "--check",
            &path_text(&patch),
        ],
        &env,
        None,
    );
    if check.code == 0 {
        return Some(true);
    }
    // A binary patch `apply` cannot read is not an answer.
    let why = check.stderr.to_lowercase();
    if why.contains("without full index line") || why.contains("binary patch") {
        None
    } else {
        Some(false)
    }
}

fn every_file_identical(
    git: Git<'_>,
    repo: &str,
    main_ref: &str,
    branch: &str,
    files: &[String],
) -> bool {
    !files.is_empty()
        && git
            .run(
                repo,
                &with_files(&["diff", "--quiet", branch, main_ref, "--"], files),
            )
            .code
            == 0
}

const NOISE_ONLY: &str = "tocca solo file generati (lock, bundle, versione): niente da perdere"; // allow-italian: shown next to the verdict

fn reversed_reason(main_ref: &str) -> String {
    format!("il suo diff si riapplica al contrario sull'albero di {main_ref}: quel contenuto è già di là")
    // allow-italian: shown next to the verdict
}

fn lines_reason(all: LineCount, substance: LineCount) -> String {
    format!(
        "{}/{} righe distintive sono già su main ({}/{} contando solo la sostanza)", // allow-italian: shown next to the verdict
        all.present, all.searched, substance.present, substance.searched
    )
}

fn undecidable_reason(all: LineCount) -> String {
    format!("non decidibile: nessuna riga distintiva (solo {} righe da {DISTINCTIVE_LINE_MIN} caratteri in su)", all.searched)
    // allow-italian: shown next to the verdict
}

/// What the verdict is asked against.
#[derive(Clone, Copy)]
pub struct AgainstMain<'a> {
    pub main_ref: &'a str,
    /// Built once per repo by a caller with many cards; `None` = built here.
    pub index: Option<&'a MainLines>,
}

/// The verdict on a delivery branch that still exists. The content proofs come
/// first: "the work is there" beats any other explanation.
pub fn classify_branch_landing(
    git: Git<'_>,
    repos: &dyn RepoReads,
    repo: &str,
    branch: &str,
    main: AgainstMain<'_>,
) -> LandingVerdict {
    use LandingOutcome::{Inside, Outside, Superseded, Undecidable};
    let main_ref = main.main_ref;
    if git
        .run(
            repo,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{main_ref}^{{commit}}"),
            ],
        )
        .code
        != 0
    {
        return LandingVerdict::bare(
            Undecidable,
            format!("non decidibile: il repo non ha {main_ref}"),
        ); // allow-italian: shown next to the verdict
    }
    let Some(own) = repos.own_commits(repo, branch, main_ref) else {
        return LandingVerdict::bare(
            Undecidable,
            "non decidibile: i commit propri del ramo non sono contabili",
        ); // allow-italian: shown next to the verdict
    };
    if own.is_empty() {
        return LandingVerdict::bare(Inside, "nessun commit proprio oltre main");
        // allow-italian: shown next to the verdict
    }
    let mut diff = collect_diff(git, repos, repo, &own);
    if diff.files.is_empty() && diff.raw_touched > 0 {
        return LandingVerdict::bare(Inside, NOISE_ONLY);
    }
    if diff.files.is_empty() {
        // Own commits that touch nothing (an `--allow-empty` to retrigger checks)
        // acquit nobody: look at the WHOLE branch, commits other branches share included.
        let all = git.run(repo, &["rev-list", &format!("{main_ref}..{branch}")]);
        let shas: Vec<String> = if all.code == 0 {
            lines(&all.stdout).map(str::to_owned).collect()
        } else {
            vec![]
        };
        diff = collect_diff(git, repos, repo, &shas);
        if diff.files.is_empty() {
            return LandingVerdict::bare(
                Inside,
                if diff.raw_touched > 0 {
                    NOISE_ONLY
                } else {
                    "nessun contenuto oltre main"
                },
            ); // allow-italian: shown next to the verdict
        }
    }
    let Diff { files, added, .. } = diff;
    let built;
    let index = match main.index {
        Some(index) => index,
        None => {
            built = main_line_index(git, repo, main_ref);
            &built
        }
    };
    let existing = files_on_main(git, repo, main_ref, &files);
    let missing_on_main: Vec<String> = files
        .iter()
        .filter(|f| !existing.contains(*f))
        .cloned()
        .collect();
    let all = count_present(&added, index, is_distinctive_line);
    let substance = count_present(&added, index, is_substance_line);
    let one = files.len() == 1;
    let count = files.len();
    let missing = missing_on_main.len();
    let verdict = |outcome, reason: String, files: Vec<String>| LandingVerdict {
        outcome,
        reason,
        lines: all,
        files,
        missing_on_main: missing_on_main.clone(),
        superseded_by: None,
        commits_after: 0,
    };

    // The only certain proof of the three. A "no" is not a verdict.
    if content_already_in_tree(git, repo, &format!("{main_ref}...{branch}"), main_ref) == Some(true)
    {
        return verdict(Inside, reversed_reason(main_ref), files);
    }
    if every_file_identical(git, repo, main_ref, branch, &files) {
        let which = if one {
            "l'unico file toccato è identico".into()
        } else {
            format!("tutti e {count} i file toccati sono identici")
        }; // allow-italian: shown next to the verdict
        return verdict(Inside, format!("{which} su main"), files); // allow-italian: shown next to the verdict
    }
    if all.passes() || substance.passes() {
        return verdict(Inside, lines_reason(all, substance), files);
    }

    // Both are needed: main changed those files AFTER, and it redid the same
    // ground. Dates alone acquitted a branch over edits that had nothing to do with it.
    let date = date_of_branch(git, repo, &own);
    let conflict = git
        .run(
            repo,
            &[
                "merge-tree",
                "--write-tree",
                "--name-only",
                main_ref,
                branch,
            ],
        )
        .code
        == 1;
    if let Some(date) = date.filter(|_| conflict) {
        if let Some(by) = find_superseding(git, repo, main_ref, &files, &existing, &date) {
            let after = commits_of_main_after(git, repo, main_ref, &files, &date);
            let which = if one {
                "l'unico file che tocca è cambiato".into()
            } else {
                format!("tutti e {count} i file che tocca sono cambiati")
            }; // allow-italian: shown next to the verdict
            let reason = format!(
                "{which} su main dopo il ramo ({}), in {after} commit; di suo su main ne restano {}/{} righe", // allow-italian: shown next to the verdict
                head(&date, 10), all.present, all.searched
            );
            return LandingVerdict {
                superseded_by: Some(by),
                commits_after: after,
                ..verdict(Superseded, reason, files)
            };
        }
    }
    if all.searched >= LINES_MIN {
        let gone = if missing > 0 {
            format!(", e {missing} dei suoi file su main non esistono")
        } else {
            String::new()
        }; // allow-italian: shown next to the verdict
        let merges = if conflict {
            "; non si fonde pulito, va ripreso a mano"
        } else {
            "; si fonde ancora pulito su main"
        }; // allow-italian: shown next to the verdict
        let reason = format!(
            "{}/{} righe distintive non sono su main{gone}{merges}",
            all.searched - all.present,
            all.searched
        ); // allow-italian: shown next to the verdict
        return verdict(Outside, reason, files);
    }
    verdict(Undecidable, undecidable_reason(all), files)
}

/// The same content proof on a delivery of which only the commit is left:
/// supersession and conflict are questions about a live branch.
pub fn classify_commit_landing(
    git: Git<'_>,
    repos: &dyn RepoReads,
    repo: &str,
    commit: &str,
    main: AgainstMain<'_>,
) -> LandingVerdict {
    use LandingOutcome::{Inside, Outside, Undecidable};
    let main_ref = main.main_ref;
    if git
        .run(
            repo,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{commit}^{{commit}}"),
            ],
        )
        .code
        != 0
    {
        return LandingVerdict::bare(
            Undecidable,
            "non decidibile: il repo non ha più quel commit",
        ); // allow-italian: shown next to the verdict
    }
    // `git show` of a clean merge prints nothing: that silence acquitted a delivery
    // none of whose files were on main.
    if words(
        &git.run(repo, &["rev-list", "--parents", "-n", "1", commit])
            .stdout,
    )
    .count()
        > 2
    {
        return LandingVerdict::bare(
            Undecidable,
            "non decidibile: la consegna è un merge, che non dice cosa porta il ramo",
        ); // allow-italian: shown next to the verdict
    }
    let Diff { files, added, .. } = collect_diff(git, repos, repo, &[commit.to_owned()]);
    if files.is_empty() {
        return LandingVerdict::bare(Inside, NOISE_ONLY);
    }
    let built;
    let index = match main.index {
        Some(index) => index,
        None => {
            built = main_line_index(git, repo, main_ref);
            &built
        }
    };
    let all = count_present(&added, index, is_distinctive_line);
    let substance = count_present(&added, index, is_substance_line);
    // `^!` is `commit^..commit` and holds on a root commit too.
    let (outcome, reason) =
        if content_already_in_tree(git, repo, &format!("{commit}^!"), main_ref) == Some(true) {
            (Inside, reversed_reason(main_ref))
        } else if all.passes() || substance.passes() {
            (Inside, lines_reason(all, substance))
        } else if all.searched >= LINES_MIN {
            (
                Outside,
                format!(
                    "{}/{} righe distintive non sono su main",
                    all.searched - all.present,
                    all.searched
                ),
            ) // allow-italian: shown next to the verdict
        } else {
            (Undecidable, undecidable_reason(all))
        };
    LandingVerdict {
        lines: all,
        files,
        ..LandingVerdict::bare(outcome, reason)
    }
}

#[cfg(test)]
mod tests {
    use super::super::fakes::{Repo, Repos, Scripted};
    use super::*;
    use crate::testing::LocalRunner;

    fn marks(prefix: &str, count: usize) -> String {
        (0..count).map(|i| format!("export const {prefix}Line{i} = \"a long line nobody else writes, number {i}\";\n")).collect()
    }

    fn branch(repo: &Repo) -> LandingVerdict {
        classify_branch_landing(
            Git::query(&LocalRunner),
            &Repos,
            repo.path(),
            "topics/x",
            AgainstMain {
                main_ref: "main",
                index: None,
            },
        )
    }

    fn commit(repo: &Repo, sha: &str) -> LandingOutcome {
        classify_commit_landing(
            Git::query(&LocalRunner),
            &Repos,
            repo.path(),
            sha,
            AgainstMain {
                main_ref: "main",
                index: None,
            },
        )
        .outcome
    }

    #[test]
    fn short_lines_punctuation_comments_and_imports_do_not_count() {
        let code = "const result = computeSomethingPrecise(alpha, beta, gamma, delta);";
        assert!(is_distinctive_line(code) && is_substance_line(code));
        assert!(!is_distinctive_line("  });") && !is_distinctive_line(&"=".repeat(70)));
        for frame in [
            format!("// {code}"),
            format!(" *  {code}"),
            "import { alpha, beta, gamma, delta, epsilon } from \"./a-long-module\";".into(),
        ] {
            assert!(
                is_distinctive_line(&frame) && !is_substance_line(&frame),
                "{frame}"
            );
        }
        let failed = Scripted::new(|_| (1, "x".repeat(80)));
        assert!(main_line_index(Git::query(&failed), "/r", "main").is_empty());
    }

    #[test]
    fn a_squash_is_inside_and_unlanded_work_is_outside() {
        let repo = Repo::new("verdict-squash");
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit("src/a.ts", &marks("one", 3), "one");
        repo.commit(
            "src/a.ts",
            &format!("{}{}", marks("one", 3), marks("two", 2)),
            "two",
        );
        let tip = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["switch", "-q", "main"]);
        let before = branch(&repo);
        assert_eq!(
            (before.outcome, before.missing_on_main),
            (LandingOutcome::Outside, vec!["src/a.ts".into()])
        );
        repo.commit(
            "src/a.ts",
            &format!("{}{}", marks("one", 3), marks("two", 2)),
            "squashed",
        );
        // The state of the checkout does not matter, and is not touched.
        repo.write("src/a.ts", "dirty\n");
        assert_eq!(
            (branch(&repo).outcome, commit(&repo, &tip)),
            (LandingOutcome::Inside, LandingOutcome::Inside)
        );
        assert_eq!(repo.read("src/a.ts"), "dirty\n");
        assert_eq!(
            content_already_in_tree(
                Git::query(&LocalRunner),
                repo.path(),
                "main...topics/never",
                "main"
            ),
            None
        );
    }

    #[test]
    fn an_empty_own_commit_does_not_acquit_the_branch() {
        let repo = Repo::new("verdict-empty");
        repo.git(&["switch", "-qc", "topics/other"]);
        repo.commit("src/a.ts", &marks("work", 6), "the real work");
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.git(&["commit", "-q", "--allow-empty", "-m", "retrigger"]);
        assert_eq!(branch(&repo).outcome, LandingOutcome::Outside);
    }

    #[test]
    fn ground_redone_by_main_is_superseded_and_an_unrelated_edit_is_not() {
        let repo = Repo::new("verdict-superseded");
        repo.commit("src/a.ts", "first\n", "first");
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit_at(
            "src/a.ts",
            &marks("mine", 8),
            "mine",
            "2026-07-19T23:00:00+02:00",
        );
        repo.git(&["switch", "-q", "main"]);
        repo.commit_at(
            "src/a.ts",
            &marks("theirs", 3),
            "theirs",
            "2026-07-22T11:00:00+02:00",
        );
        let got = branch(&repo);
        assert_eq!(
            (got.outcome, got.commits_after),
            (LandingOutcome::Superseded, 1)
        );
        assert_eq!(
            got.superseded_by.map(|c| c.subject).as_deref(),
            Some("theirs")
        );

        let repo = Repo::new("verdict-appended");
        repo.commit("doc.md", "top\n1\n2\n3\n4\n5\n6\nend\n", "doc");
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit_at(
            "doc.md",
            &format!("top\n1\n2\n3\n4\n5\n6\nend\n{}", marks("section", 4)),
            "section",
            "2026-07-19T23:00:00+02:00",
        );
        repo.git(&["switch", "-q", "main"]);
        repo.commit_at(
            "doc.md",
            "TOP\n1\n2\n3\n4\n5\n6\nend\n",
            "elsewhere",
            "2026-07-22T11:00:00+02:00",
        );
        assert_eq!(branch(&repo).outcome, LandingOutcome::Outside);
    }

    #[test]
    fn a_merge_a_missing_commit_and_short_lines_are_undecidable() {
        let repo = Repo::new("verdict-merge");
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit("a", "short\n", "short");
        assert_eq!(branch(&repo).outcome, LandingOutcome::Undecidable);
        repo.git(&["switch", "-q", "main"]);
        repo.commit("b", "b\n", "main moves");
        repo.git(&["switch", "-q", "topics/x"]);
        repo.git(&["merge", "-q", "--no-edit", "main"]);
        assert_eq!(commit(&repo, "HEAD"), LandingOutcome::Undecidable);
        assert_eq!(commit(&repo, &"0".repeat(40)), LandingOutcome::Undecidable);
    }
}
