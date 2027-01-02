//! Pictures and clips the specs of a card wrote in its CI, brought onto the card.

use std::collections::{BTreeMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use regex::Regex;

use super::js;
use super::rollup::latest_run_id;
use super::spawn::{argv, Spawn, CALL_TIMEOUT_MS};
use super::temp::TempDir;
use crate::ports::ci::{Board, Got, NewComment, Pictures, SpecPick, TaskPatch, TaskUpdate};

/// A card's own evidence, and the merged shots of every e2e shard.
const ARTIFACTS: [&str; 2] = ["card-evidence-*", "e2e-screens"];
/// The comment cap of `addComment`.
pub const CARD_EVIDENCE_MAX_FILES: usize = 8;
pub const CARD_EVIDENCE_MAX_BYTES: u64 = 25 * 1024 * 1024;

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn name_of(path: &str) -> String {
    Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// A path as JavaScript sorts it.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Key(Vec<u16>);

/// Every evidence file under `dir`, by name. Each artifact is a folder of its
/// own and the same test can run in two shards: a path seen in one is skipped in the next.
pub fn collect_evidence_files(dir: &Path, limit: usize) -> io::Result<Vec<String>> {
    fn walk(dir: &Path, inside: &[String], found: &mut BTreeMap<Key, String>) -> io::Result<()> {
        let mut names = std::fs::read_dir(dir)?.map(|e| Ok(e?.file_name().to_string_lossy().into_owned())).collect::<io::Result<Vec<_>>>()?;
        names.sort_by(|a, b| js::compare(a, b));
        for name in names {
            let path = dir.join(&name);
            let stat = std::fs::metadata(&path)?;
            let mut below = inside.to_vec();
            below.push(name);
            if stat.is_dir() {
                walk(&path, &below, found)?;
            } else if is_evidence(&path) && (1..=CARD_EVIDENCE_MAX_BYTES).contains(&stat.len()) {
                // The first folder is the artifact's own name.
                let key = if below.len() > 1 { below[1..].join("/") } else { below[0].clone() };
                found.entry(Key(key.encode_utf16().collect())).or_insert_with(|| text(&path));
            }
        }
        Ok(())
    }
    let mut found = BTreeMap::new();
    if dir.exists() {
        walk(dir, &[], &mut found)?;
    }
    Ok(found.into_values().take(limit).collect())
}

fn is_evidence(path: &Path) -> bool {
    path.extension().is_some_and(|e| matches!(e.to_string_lossy().to_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webm" | "mp4"))
}

/// Lowercase letters and digits, so `BoardCard` matches `board-card`.
fn fold(text: &str) -> String {
    text.to_lowercase().chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).collect()
}

fn is_png(path: &str) -> bool {
    path.to_ascii_lowercase().ends_with(".png")
}

/// `name-1440.png` to `name`.
fn stem_of(path: &str) -> String {
    let stem = file_stem(path);
    match stem.rsplit_once('-') {
        Some((head, width)) if (3..=4).contains(&width.len()) && width.bytes().all(|b| b.is_ascii_digit()) => head.to_string(),
        _ => stem,
    }
}

/// `tests/e2e/<path>.spec.ts` (and its variants) to `<path>`.
fn spec_name(file: &str) -> Option<&str> {
    let rest = file.strip_prefix("tests/e2e/")?;
    ["ts", "js", "cts", "mts", "cjs", "mjs"].iter().find_map(|ext| rest.strip_suffix(ext)?.strip_suffix(".spec.")).filter(|name| !name.is_empty())
}

/// A template literal, or the basename of a path, that may compose a shot name.
static COMPOSED_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[`/]((?:[A-Za-z0-9_-]|\$\{[^{}`]*\})+)(?:\.png)?`").expect("fixed pattern"));
static VARIABLE_PART: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\$\{[^{}`]*\}").expect("fixed pattern"));

/// The shot names a spec composes (`file-hover-${name}-${theme}`), each `${...}` a variable part.
/// One that is nearly all variable names nothing.
fn composed_names(text: &str) -> Vec<Regex> {
    COMPOSED_NAME
        .captures_iter(text)
        .filter_map(|found| {
            let name = found.get(1)?.as_str();
            let parts: Vec<&str> = VARIABLE_PART.split(name).collect();
            if !name.contains("${") || fold(&parts.concat()).len() < 4 {
                return None;
            }
            // The parts are letters, digits, `_` and `-`: nothing to escape.
            Regex::new(&format!("^{}$", parts.join(".+"))).ok()
        })
        .collect()
}

/// `name-1440.png` to `name-1440`.
fn file_stem(path: &str) -> String {
    Path::new(path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The picture that shows the surface the card touched, or `None`: the card then
/// says so instead of showing the generic example. The 1440 width wins among equals.
/// When the card wrote or changed a related spec, only its specs are asked.
/// Names are read below `root`: the download folder has a random one, and a `1440` in it made every shot the wide one.
pub fn pick_evidence_preview(pictures: &dyn Pictures, root: &Path, paths: &[String], touched: &[String], specs: &[SpecPick]) -> Option<String> {
    let ui: Vec<String> = touched.iter().filter(|f| f.starts_with("client/src/") && !f.contains(".test.") && !f.contains(".spec.")).cloned().collect();
    if ui.is_empty() {
        return None;
    }
    let below = |p: &str| Path::new(p).strip_prefix(root).map_or_else(|_| p.to_string(), text);
    let mut pngs: Vec<&String> = paths.iter().filter(|p| is_png(p)).collect();
    pngs.sort_by(|a, b| js::compare(a, b));
    if !specs.is_empty() {
        // A shot belongs to a spec when the spec source names its stem, whole or composed.
        let own = specs.iter().any(|s| touched.contains(&s.file));
        let mut specs: Vec<&SpecPick> = specs.iter().filter(|s| !own || touched.contains(&s.file)).collect();
        specs.sort_by(|a, b| a.rank.total_cmp(&b.rank));
        return specs.iter().find_map(|spec| {
            let long_enough = |p: &&&String| stem_of(p).encode_utf16().count() >= 5;
            let mut mine: Vec<&&String> = pngs.iter().filter(long_enough).filter(|p| spec.text.contains(&stem_of(p))).collect();
            if mine.is_empty() {
                // A composed name may carry the width in its middle: the whole file name is tried too.
                let composed = composed_names(&spec.text);
                let matches = |p: &str| composed.iter().any(|re| re.is_match(&stem_of(p)) || re.is_match(&file_stem(p)));
                mine = pngs.iter().filter(long_enough).filter(|p| matches(p)).collect();
            }
            mine.iter().find(|p| below(p).contains("1440")).or(mine.first()).map(|p| (**p).clone())
        });
    }
    let mut tokens: HashSet<String> = pictures.preview_view(&ui).map(|view| if view == "tabs" { "tab".into() } else { view }).into_iter().collect();
    let last = |path: &str| path.rsplit('/').next().unwrap_or_default().to_string();
    // A shot is named after its spec, not after the component.
    let of_specs = touched.iter().filter_map(|f| spec_name(f)).map(|name| fold(&last(name)));
    let of_files = ui.iter().map(|f| {
        let name = last(f);
        fold(name.rsplit_once('.').filter(|(_, ext)| !ext.is_empty()).map_or(name.as_str(), |(base, _)| base))
    });
    tokens.extend(of_specs.chain(of_files).filter(|t| t.len() >= 5));
    let mut best: Option<(&String, f64)> = None;
    for path in pngs {
        let name = fold(&below(path));
        let mut score = tokens.iter().filter(|t| name.contains(t.as_str())).count() as f64;
        if score == 0.0 {
            continue;
        }
        if name.contains("1440") {
            score += 0.5;
        }
        if best.is_none_or(|(_, top)| score > top) {
            best = Some((path, score));
        }
    }
    best.map(|(path, _)| path.clone())
}

/// What was brought from the CI run of a commit.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fetched {
    pub files: Vec<String>,
    pub preview: Option<String>,
    pub run_found: bool,
}

pub struct CardPictures {
    pub board: Arc<dyn Board>,
    pub pictures: Arc<dyn Pictures>,
    pub spawn: Arc<dyn Spawn>,
    /// `~/.topics/media`.
    pub media: PathBuf,
}

impl CardPictures {
    /// Downloads the evidence of the CI run of `sha` and copies it to `out_dir`.
    /// No run or no artifact answers an empty list.
    pub async fn fetch(&self, cwd: &str, sha: &str, out_dir: &Path, touched: &[String]) -> io::Result<Fetched> {
        let mut got = Fetched::default();
        let Some(id) = latest_run_id(&*self.spawn, cwd, sha).await.filter(|id| id.bytes().all(|b| b.is_ascii_digit())) else { return Ok(got) };
        got.run_found = true;
        let tmp = TempDir::new("card-evidence-")?;
        let mut all = Vec::new();
        for (i, pattern) in ARTIFACTS.iter().enumerate() {
            let dir = tmp.path().join(i.to_string());
            let download = argv(&["gh", "run", "download", &id, "-p", pattern, "-D", &text(&dir)]);
            if self.spawn.run(&download, cwd, CALL_TIMEOUT_MS).await.code == 0 {
                all.extend(collect_evidence_files(&dir, usize::MAX)?);
            }
        }
        if all.is_empty() {
            return Ok(got);
        }
        let specs = self.pictures.related_specs(cwd, touched).await;
        // Chosen over every file; the cap only trims what goes next to it.
        let chosen = pick_evidence_preview(&*self.pictures, tmp.path(), &all, touched, &specs);
        let others = all.into_iter().filter(|f| Some(f) != chosen.as_ref());
        let files: Vec<String> = chosen.iter().cloned().chain(others).take(CARD_EVIDENCE_MAX_FILES).collect();
        std::fs::create_dir_all(out_dir)?;
        let mut seen = HashSet::new();
        for (i, file) in files.iter().enumerate() {
            let mut name = name_of(file);
            if seen.contains(&name) {
                let folder = Path::new(file).parent().map(|p| name_of(&text(p))).unwrap_or_default();
                name = format!("{folder}-{name}");
            }
            if seen.contains(&name) {
                name = format!("{i}-{name}");
            }
            let to = out_dir.join(&name);
            seen.insert(name);
            let (from, dest) = (file.clone(), to.clone());
            // A clip can weigh megabytes: copied off the async threads.
            tokio::task::spawn_blocking(move || std::fs::copy(from, dest)).await.map_err(io::Error::other)??;
            if chosen.as_ref() == Some(file) {
                got.preview = Some(text(&to));
            }
            got.files.push(text(&to));
        }
        Ok(got)
    }

    /// The card's pictures land in its file list once its CI is green.
    /// Best-effort. `at`: the commit and checkout the CI was measured on;
    /// otherwise the card's delivery commit in `repo`.
    pub async fn attach(&self, task_id: &str, at: Option<(&str, &str)>, repo: Option<&str>) {
        if let Err(e) = self.attach_or_fail(task_id, at, repo).await {
            eprintln!("[ci-card-evidence] {e}");
        }
    }

    async fn preview_of(&self, task_id: &str) -> Got<Option<String>> {
        let card = self.board.get(task_id, None).await?;
        Ok(card.and_then(|c| c.task.text("previewImage").map(|p| js::trim(p).to_string())))
    }

    async fn attach_or_fail(&self, task_id: &str, at: Option<(&str, &str)>, repo: Option<&str>) -> Got<()> {
        let sha = match at {
            Some((sha, _)) => Some(sha.to_string()),
            None => self.board.get(task_id, None).await?.and_then(|c| c.task.text("deliveryCommit").map(str::to_string)),
        };
        let cwd = at.map(|(_, cwd)| cwd).or(repo).filter(|c| !c.is_empty());
        let (Some(sha), Some(cwd)) = (sha.filter(|s| !s.is_empty()), cwd) else { return Ok(()) };
        let card_dir = self.media.join("ci-evidence").join(task_id);
        let out_dir = card_dir.join(js::cut(&sha, 12));
        if out_dir.exists() {
            return Ok(());
        }
        let diff = self.spawn.run(&argv(&["git", "diff", "--name-only", &format!("origin/{}...{sha}", topics_server_core::work_branch::of(std::path::Path::new(cwd)))]), cwd, CALL_TIMEOUT_MS).await;
        let touched: Vec<String> = if diff.code == 0 { diff.out.split('\n').map(js::trim).filter(|l| !l.is_empty()).map(str::to_string).collect() } else { Vec::new() };
        let got = self.fetch(cwd, &sha, &out_dir, &touched).await.map_err(|e| e.to_string())?;
        let touches_ui = touched.iter().any(|f| f.starts_with("client/src/"));
        let short = js::cut(&sha, 8);
        let say = |words: String| self.board.add_comment(NewComment::service(task_id, words));
        let current = self.preview_of(task_id).await?;
        // A shot put on the card for an earlier commit: ours to replace, unlike an agent's.
        let inside = |dir: &Path| current.as_deref().is_some_and(|c| c.starts_with(&format!("{}{}", text(dir), std::path::MAIN_SEPARATOR)));
        let earlier = inside(&card_dir) && !inside(&out_dir);
        let stale = format!("La CI su {short} non ha uno scatto della parte di app toccata: l'anteprima sulla card è di un commit precedente.");
        if got.files.is_empty() {
            if got.run_found && (earlier || touches_ui) {
                say(if earlier { stale } else { format!("Nessuno scatto e2e della CI su {short}: l'anteprima non mostra la parte di app toccata dalla card.") }).await?;
            }
            return Ok(());
        }
        let shots = NewComment::service(task_id, format!("Foto e video dei test della CI su {short}."));
        self.board.add_comment(NewComment { media: got.files, ..shots }).await?;
        if let Some(preview) = got.preview {
            // An agent's own preview is never overwritten.
            if earlier || !self.pictures.is_durable_preview(current.as_deref()) {
                let patch = TaskPatch { preview_image: Some(preview), ..TaskPatch::default() };
                self.board.update(TaskUpdate { task_id: task_id.into(), actor: "agent".into(), by: "verifier".into(), patch, ..TaskUpdate::default() }).await?;
            }
        } else if earlier || touches_ui {
            say(if earlier { stale } else { "Nessuno scatto e2e mostra la parte di app toccata: l'anteprima resta quella automatica, che può essere il topic di esempio.".into() }).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Nothing;
    #[async_trait::async_trait]
    impl Pictures for Nothing {
        fn preview_view(&self, _: &[String]) -> Option<String> {
            None
        }
        fn is_durable_preview(&self, _: Option<&str>) -> bool {
            false
        }
        async fn related_specs(&self, _: &str, _: &[String]) -> Vec<SpecPick> {
            Vec::new()
        }
    }

    // PREVIEW-CI-SHOT-01: the folder a run is downloaded in has a random name, and one in two thousand holds a `1440`.
    #[test]
    fn a_1440_in_the_name_of_the_download_folder_makes_no_shot_the_wide_one() {
        let touched = ["client/src/components/Board/BoardCard.tsx".to_string()];
        let spec = SpecPick { file: "tests/e2e/board.spec.ts".into(), text: "board-card-390.png board-card-1440.png".into(), rank: 0.0 };
        for folder in ["/tmp/card-evidence-0c5e7d", "/tmp/card-evidence-0c1440"] {
            let shots = ["a/board-card-0390.png", "b/board-card-1440.png"].map(|n| format!("{folder}/{n}"));
            for specs in [vec![], vec![spec.clone()]] {
                let chosen = pick_evidence_preview(&Nothing, Path::new(folder), &shots, &touched, &specs);
                assert_eq!(chosen.as_ref(), Some(&shots[1]), "{} specs", specs.len());
            }
        }
    }
}
