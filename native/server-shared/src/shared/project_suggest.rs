//! `shared/project-suggest.ts`: which project a scheduled job or a channel
//! belongs to, when its own name or folder says so. It only ever proposes: a
//! doubt (two projects named with the same weight) answers with nothing.

use std::collections::HashSet;
use std::sync::LazyLock;

use serde::Serialize;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

pub struct SuggestProject {
    pub id: String,
    pub name: String,
    pub path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SuggestReason {
    Name,
    Folder,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSuggestion {
    pub project_id: String,
    pub reason: SuggestReason,
}

/// Lowercase words without accents or marks: «#⏳-River-Forum» gives [river, forum].
pub fn name_words(text: &str) -> Vec<String> {
    static SEPARATOR: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"[^\p{L}\p{N}]+").expect("a fixed pattern"));
    let bare: String = text.nfd().filter(|c| !is_combining_mark(*c)).collect();
    SEPARATOR.split(&bare.to_lowercase()).filter(|w| !w.is_empty()).map(str::to_owned).collect()
}

fn position_of(words: &[String], wanted: &[String]) -> Option<usize> {
    if wanted.is_empty() {
        return None;
    }
    words.windows(wanted.len()).position(|window| window == wanted)
}

fn trim_slash(path: &str) -> &str {
    path.trim_end_matches(['/', '\\'])
}

fn folder_of(path: &str) -> &str {
    trim_slash(path).rsplit(['/', '\\']).next().unwrap_or("")
}

/// `who_names` are the agents and the people here: «#notes-with-ada» says who
/// answers there, not that it belongs to a project called «Ada».
pub fn suggest_project(name: &str, paths: &[String], projects: &[SuggestProject], who_names: &[String]) -> Option<ProjectSuggestion> {
    let who: HashSet<String> = who_names.iter().map(|n| name_words(n).join(" ")).collect();
    let words = name_words(name);
    // (project id, words of the label, where it starts)
    let named: Vec<(&str, usize, usize)> = projects
        .iter()
        .filter_map(|project| {
            let mut hits: Vec<(usize, usize)> = [project.name.as_str(), folder_of(&project.path)]
                .into_iter()
                .map(name_words)
                .filter(|label| label.concat().encode_utf16().count() >= 3 && !who.contains(&label.join(" ")))
                .filter_map(|label| position_of(&words, &label).map(|at| (label.len(), at)))
                .collect();
            hits.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
            hits.first().map(|&(size, at)| (project.id.as_str(), size, at))
        })
        .collect();
    let by = |id: &str, reason| Some(ProjectSuggestion { project_id: id.to_owned(), reason });
    if let Some(size) = named.iter().map(|hit| hit.1).max() {
        let longest: Vec<_> = named.iter().filter(|hit| hit.1 == size).collect();
        // «Harbor: figures for Meadow» opens with its own project; two names further in are a doubt.
        let own: Vec<_> = if longest.len() == 1 { longest } else { longest.into_iter().filter(|hit| hit.2 == 0).collect() };
        return match own.as_slice() {
            [only] => by(only.0, SuggestReason::Name),
            _ => None,
        };
    }
    let inside = |path: &str| -> Option<&str> {
        let mut found: Vec<&SuggestProject> = projects
            .iter()
            .filter(|p| {
                let base = trim_slash(&p.path);
                path == base || path.strip_prefix(base).is_some_and(|rest| rest.starts_with(['/', '\\']))
            })
            .collect();
        found.sort_by(|a, b| b.path.len().cmp(&a.path.len()));
        found.first().map(|p| p.id.as_str())
    };
    let homes: HashSet<&str> = paths.iter().filter_map(|p| inside(trim_slash(p))).collect();
    match homes.into_iter().collect::<Vec<_>>().as_slice() {
        [only] => by(only, SuggestReason::Folder),
        _ => None,
    }
}

/// The absolute paths a command names, in its words and inside a `sh -c` line.
pub fn command_paths(argv: &[String], cwd: Option<&str>) -> Vec<String> {
    static PATH: LazyLock<fancy_regex::Regex> = LazyLock::new(|| {
        fancy_regex::Regex::new(r#"(?<![A-Za-z0-9_.~-])(?:[A-Za-z]:\\|/)[^\s\x{feff}"'`;|&<>()$]+"#).expect("a fixed pattern")
    });
    let mut out: Vec<String> = cwd.filter(|c| !trim_slash(c).is_empty()).map(str::to_owned).into_iter().collect();
    for word in argv {
        out.extend(PATH.find_iter(word).filter_map(Result::ok).map(|m| m.as_str().to_owned()));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn projects() -> Vec<SuggestProject> {
        [("h", "Harbor", "/w/harbor"), ("m", "Meadow", "/w/meadow"), ("r", "River Forum", "/w/rf"), ("a", "Ada", "/w/ada"), ("n", "Nest", "/w/meadow/nest")]
            .map(|(id, name, path)| SuggestProject { id: id.into(), name: name.into(), path: path.into() })
            .into()
    }

    fn named(name: &str) -> Option<String> {
        suggest_project(name, &[], &projects(), &["Ada".to_owned()]).map(|s| s.project_id)
    }

    #[test]
    fn a_name_proposes_one_project_or_none() {
        assert_eq!(name_words("#⏳-Rìver-Forum"), ["river", "forum"]);
        assert_eq!(named("#⏳-River-Forum").as_deref(), Some("r"));
        assert_eq!(named("Harbor: figures for Meadow").as_deref(), Some("h"));
        assert_eq!(named("figures of harbor and meadow"), None);
        assert_eq!(named("notes-with-ada"), None);
        assert_eq!(named("nothing here"), None);
    }

    #[test]
    fn a_folder_proposes_the_deepest_project_that_holds_it() {
        let argv: Vec<String> = ["sh", "-c", "cd /w/meadow/nest/x && ./run.sh; echo a/b ~/c"].map(String::from).into();
        assert_eq!(command_paths(&argv, Some("/")), ["/w/meadow/nest/x"]);
        let found = suggest_project("job", &command_paths(&argv, None), &projects(), &[]);
        assert_eq!(found, Some(ProjectSuggestion { project_id: "n".into(), reason: SuggestReason::Folder }));
        let two = ["/w/harbor/a".to_owned(), "/w/meadow".to_owned()];
        assert_eq!(suggest_project("job", &two, &projects(), &[]), None);
    }
}
