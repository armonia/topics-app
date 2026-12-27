//! Two cards that wrote a new requirement under the same "next free id": the text
//! merges clean and the spec defines the id twice. The branch's own definition is
//! given the next free number; when whose is whose cannot be told, nobody guesses.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use super::dirt::amend_with_staged_rewrite;
use super::service::MergePorts;
use super::text::lines;
use crate::ports::{Answer, DuplicatePlan, Thrown};

const SPECS_DIR: &str = "openspec/specs";

pub(super) enum Renumbered {
    /// With a sentence for the thread when something was renumbered.
    Done(Option<String>),
    Ambiguous {
        id: String,
        free_id: String,
        file: String,
    },
}

struct Renamed {
    old_id: String,
    new_id: String,
}

fn read(path: &Path) -> Answer<String> {
    let bytes = std::fs::read(path).map_err(|e| Thrown(format!("{}: {e}", path.display())))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn write(path: &Path, text: &str) -> Answer<()> {
    std::fs::write(path, text).map_err(|e| Thrown(format!("{}: {e}", path.display())))
}

/// One merge seen from the branch: where it started and what main has.
struct Merge<'a> {
    ports: &'a MergePorts,
    cwd: &'a str,
    fork: String,
    before: &'a str,
    main: &'a str,
}

impl Merge<'_> {
    fn path(&self, file: &str) -> PathBuf {
        Path::new(self.cwd).join(file)
    }

    /// The lines of `file` at `commit` that the BRANCH wrote. By blame, not by
    /// text: main can hold the very same line of its own.
    fn branch_lines(
        &self,
        commit: &str,
        file: &str,
        on_main: &mut HashMap<String, bool>,
    ) -> Answer<BTreeSet<usize>> {
        let blame = self
            .ports
            .git(self.cwd, &["blame", "--porcelain", commit, "--", file])?;
        if blame.code != 0 {
            return Ok(BTreeSet::new());
        }
        let author_of: BTreeMap<usize, &str> =
            blame.stdout.split('\n').filter_map(blamed_line).collect();
        let mut own = BTreeSet::new();
        for (number, sha) in author_of {
            let known = match on_main.get(sha) {
                Some(known) => *known,
                None => {
                    let known = self
                        .ports
                        .holds(self.cwd, &["merge-base", "--is-ancestor", sha, self.main])?;
                    on_main.insert(sha.to_owned(), known);
                    known
                }
            };
            if !known {
                own.insert(number);
            }
        }
        Ok(own)
    }

    /// Did both sides add this very line at the same spot, so that git kept one
    /// copy: rewriting it would take main's reference away.
    fn collapsed(&self, file: &str, line: &str) -> Answer<bool> {
        let times = |text: &str| text.split('\n').filter(|l| *l == line).count();
        let at = |reference: &str| -> Answer<usize> {
            let shown = self
                .ports
                .git(self.cwd, &["show", &format!("{reference}:{file}")])?;
            Ok(if shown.code == 0 {
                times(&shown.stdout)
            } else {
                0
            })
        };
        let (fork, branch, main) = (at(&self.fork)?, at(self.before)?, at(self.main)?);
        let path = self.path(file);
        let merged = if path.exists() {
            times(&read(&path)?)
        } else {
            0
        };
        Ok(merged + fork < branch + main)
    }
}

/// `/^([0-9a-f]{40})\s+\d+\s+(\d+)/` of a blame header.
fn blamed_line(line: &str) -> Option<(usize, &str)> {
    let mut words = line.split_ascii_whitespace();
    let sha = words.next().filter(|w| {
        line.starts_with(w)
            && w.len() == 40
            && w.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })?;
    words.next()?.parse::<u64>().ok()?;
    Some((words.next()?.parse().ok()?, sha))
}

fn changed(ports: &MergePorts, cwd: &str, args: &[&str]) -> Answer<Vec<String>> {
    let diff = ports.git(cwd, args)?;
    Ok(if diff.code == 0 {
        lines(&diff.stdout)
    } else {
        Vec::new()
    })
}

pub(super) fn duplicate_spec_ids(
    ports: &MergePorts,
    cwd: &str,
    before: &str,
    main: &str,
) -> Answer<Renumbered> {
    let merged = ports.word(cwd, &["rev-parse", "HEAD"])?;
    let Some(fork) = ports.word(cwd, &["merge-base", before, main])? else {
        return Ok(Renumbered::Done(None));
    };
    let mut specs = changed(
        ports,
        cwd,
        &["diff", "--name-only", &fork, before, "--", SPECS_DIR],
    )?;
    specs.retain(|f| f.ends_with(".md"));
    if specs.is_empty() {
        return Ok(Renumbered::Done(None));
    }
    let merge = Merge {
        ports,
        cwd,
        fork,
        before,
        main,
    };
    let mut renamed: Vec<Renamed> = Vec::new();
    for file in &specs {
        let path = merge.path(file);
        if !path.exists() {
            continue;
        }
        let text = read(&path)?;
        let on_main = ports.git(cwd, &["show", &format!("{main}:{file}")])?;
        let plans = ports.spec_ids.plan_duplicate_ids(
            &text,
            (on_main.code == 0).then_some(on_main.stdout.as_str()),
        )?;
        let mut found = Vec::new();
        for plan in plans {
            match plan {
                DuplicatePlan::Ambiguous { id, free_id } => {
                    return Ok(Renumbered::Ambiguous {
                        id,
                        free_id,
                        file: file.clone(),
                    })
                }
                DuplicatePlan::Renumber {
                    id,
                    new_id,
                    branch_occurrence,
                } => found.push((id, new_id, branch_occurrence)),
            }
        }
        // From the end of the file, so the offsets still to use stay true.
        found.sort_by_key(|(_, _, occurrence)| std::cmp::Reverse(occurrence.id_start));
        let mut rewritten = text.clone();
        for (old_id, new_id, occurrence) in found {
            rewritten = ports
                .spec_ids
                .apply_renumber(&rewritten, &occurrence, &new_id)?;
            renamed.push(Renamed { old_id, new_id });
        }
        if rewritten != text {
            write(&path, &rewritten)?;
        }
    }
    if renamed.is_empty() {
        return Ok(Renumbered::Done(None));
    }
    let mut on_main = HashMap::new();
    for file in changed(ports, cwd, &["diff", "--name-only", &merge.fork, before])? {
        let path = merge.path(&file);
        if specs.contains(&file) || !path.exists() {
            continue;
        }
        let original = read(&path)?;
        if !renamed.iter().any(|r| original.contains(&r.old_id)) {
            continue;
        }
        let own = match &merged {
            Some(commit) => merge.branch_lines(commit, &file, &mut on_main)?,
            None => BTreeSet::new(),
        };
        if own.is_empty() {
            continue;
        }
        let owned: Vec<usize> = own.iter().copied().collect();
        let mut text = original.clone();
        for Renamed { old_id, new_id } in &renamed {
            let mut collapsed = Vec::new();
            for (at, line) in text.split('\n').enumerate() {
                if own.contains(&(at + 1))
                    && line.contains(old_id.as_str())
                    && merge.collapsed(&file, line)?
                {
                    collapsed.push(at + 1);
                }
            }
            match ports
                .spec_ids
                .rewrite_references(&text, old_id, new_id, &owned, &collapsed)?
            {
                Some(after) => text = after,
                None => {
                    return Ok(Renumbered::Ambiguous {
                        id: old_id.clone(),
                        free_id: new_id.clone(),
                        file,
                    })
                }
            }
        }
        if text != original {
            write(&path, &text)?;
        }
    }
    if !amend_with_staged_rewrite(ports.git.as_ref(), ports.checkouts.as_ref(), cwd)? {
        return Ok(Renumbered::Done(None));
    }
    Ok(Renumbered::Done(Some(match renamed.as_slice() {
        [one] => format!("l'id `{}` era definito due volte nella spec fusa: quello del ramo l'ho rinumerato in `{}` (e i suoi @covers/riferimenti nei file che il ramo ha toccato)", one.old_id, one.new_id), // allow-italian: shown on the card
        many => {
            let list = many.iter().map(|r| format!("{} -> {}", r.old_id, r.new_id)).collect::<Vec<_>>().join(", ");
            format!("{} id erano definiti due volte nella spec fusa: quelli del ramo li ho rinumerati ({list}) insieme ai loro @covers/riferimenti", many.len()) // allow-italian: shown on the card
        }
    })))
}
