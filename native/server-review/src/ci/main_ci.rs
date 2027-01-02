//! The CI of main, watched for the red no card owns: the newest commit of main
//! whose push CI has an answer. Green: nothing. Red and not owned: one card for
//! the commit. Pending: asked again at the next sweep.

use topics_server_core::work_branch;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};

use async_trait::async_trait;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::js::iso_time;

use super::etag::conditional_api;
use super::evidence::CI_CONFIG_PATH;
use super::github::GithubPort;
use super::js;
use super::quarantine::{quarantine_alarms, quarantine_entries, queue_alarms, queue_reds, QueueRed, DAY_MS, MAX_AGE_DAYS, MAX_HOLD_HOURS, RELEASE_AFTER_GREENS};
use super::spawn::{argv, Spawn, CALL_TIMEOUT_MS};
use super::temp::TempDir;
use crate::ports::ci::{Git, GitOutput, Got};

/// The unit suite's own JUnit report, as `ci.yml` names it.
const JUNIT_ARTIFACT: &str = "specflow-unit-junit";
const JUNIT_FILE: &str = "bun-junit.xml";
/// A commit this young may simply not have its run listed yet.
pub const RUN_APPEARS_WITHIN_S: f64 = 600.0;
const GIT_TIMEOUT_MS: u64 = 60_000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MainCiState {
    Pass,
    Fail,
    Pending,
    #[default]
    None,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MainCiVerdict {
    pub state: MainCiState,
    /// The jobs that failed, by name.
    pub failed: Vec<String>,
    pub url: Option<String>,
    /// The failing tests, when the run has a JUnit report; never an empty list.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_tests: Option<Vec<String>>,
}

impl MainCiVerdict {
    fn new(state: MainCiState, url: Option<String>) -> Self {
        Self { state, url, ..Self::default() }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct MainCiCommit {
    pub sha: String,
    pub subject: String,
    /// Unix seconds.
    pub at: f64,
}

/// What the watch needs to know about one repository's main.
#[async_trait]
pub trait MainCiPort: Send + Sync {
    /// The latest commits of main, first-parent, newest first.
    async fn recent(&self) -> Got<Vec<MainCiCommit>>;
    /// What the CI of the PUSH of `sha` said.
    async fn verdict(&self, sha: &str) -> Got<MainCiVerdict>;
    /// `commit` came into main with `sha` and not before.
    async fn enters_at(&self, commit: &str, sha: &str) -> Got<bool>;
    /// The quarantine state; `None` when there is none.
    async fn quarantine(&self) -> Got<Option<String>> {
        Ok(None)
    }
    /// The outcome of the last e2e nightly; `None` when there is none.
    async fn nightly(&self) -> Got<Option<String>> {
        Ok(None)
    }
}

/// The failing `<testcase>`s of a JUnit report, as `classname > name`.
pub fn failing_test_names(xml: &str) -> Vec<String> {
    static CASE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<testcase\b([^>]*)(?:/>|>((?s:.*?))</testcase>)").expect("static pattern"));
    static BAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<failure\b|<error\b").expect("static pattern"));
    static CLASS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\bclassname="([^"]*)""#).expect("static pattern"));
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\bname="([^"]*)""#).expect("static pattern"));
    let first = |pattern: &Regex, text: &str| pattern.captures(text).map(|m| m[1].to_string()).unwrap_or_default();
    CASE.captures_iter(xml)
        .filter(|m| BAD.is_match(m.get(2).map_or("", |b| b.as_str())))
        .map(|m| {
            let (class, name) = (first(&CLASS, &m[1]), first(&NAME, &m[1]));
            if class.is_empty() {
                name
            } else {
                format!("{class} > {name}")
            }
        })
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MainCiOutcome {
    NoCi,
    Pending,
    Green,
    Owned,
    Exists,
    Opened,
}

/// Who answers for a red of main.
#[async_trait]
pub trait RedKeeper: Send + Sync {
    /// A card of the `after` rule is working on this red already.
    async fn owned(&self, sha: &str, port: &dyn MainCiPort) -> bool;
    /// Opens the card; `false`: one exists already.
    async fn open(&self, commit: &MainCiCommit, verdict: &MainCiVerdict) -> Got<bool>;
}

/// The newest commit with an answer; `Err` is "not yet": pending, or too young to have a run.
async fn newest_answer(port: &dyn MainCiPort, now_ms: i64) -> Got<Result<Option<(MainCiCommit, MainCiVerdict)>, ()>> {
    for commit in port.recent().await? {
        let verdict = port.verdict(&commit.sha).await?;
        match verdict.state {
            MainCiState::Pending => return Ok(Err(())),
            MainCiState::None if now_ms as f64 / 1000.0 - commit.at < RUN_APPEARS_WITHIN_S => return Ok(Err(())),
            // No CI ran for this commit: the one before it speaks.
            MainCiState::None => {}
            MainCiState::Pass | MainCiState::Fail => return Ok(Ok(Some((commit, verdict)))),
        }
    }
    Ok(Ok(None))
}

/// Looks at the newest commit of main that has an answer; acts only on a red.
pub async fn watch_main_ci(port: &dyn MainCiPort, keeper: &dyn RedKeeper, now_ms: i64) -> Got<MainCiOutcome> {
    let (commit, verdict) = match newest_answer(port, now_ms).await? {
        Err(()) => return Ok(MainCiOutcome::Pending),
        Ok(None) => return Ok(MainCiOutcome::NoCi),
        Ok(Some((_, verdict))) if verdict.state == MainCiState::Pass => return Ok(MainCiOutcome::Green),
        Ok(Some(red)) => red,
    };
    if keeper.owned(&commit.sha, port).await {
        return Ok(MainCiOutcome::Owned);
    }
    Ok(if keeper.open(&commit, &verdict).await? { MainCiOutcome::Opened } else { MainCiOutcome::Exists })
}

/// Why a land must wait: main is red. A guess is not a refusal: `None` = go ahead.
pub async fn main_red_stop(port: &dyn MainCiPort, now_ms: i64) -> Got<Option<String>> {
    let Ok(Some((commit, verdict))) = newest_answer(port, now_ms).await? else { return Ok(None) };
    if verdict.state == MainCiState::Pass {
        return Ok(None);
    }
    let jobs = if verdict.failed.is_empty() { String::new() } else { format!(" ({})", verdict.failed.join(", ")) };
    let url = verdict.url.filter(|u| !u.is_empty()).map(|u| format!(" ({u})")).unwrap_or_default();
    Ok(Some(format!("the CI of main is red on {}{jobs}: landing on a red main proves nothing, so the land waits for the repair{url}", js::cut(&commit.sha, 8))))
}

/// The failing jobs and the run, as the card reads them.
pub fn describe_main_red(c: &MainCiCommit, v: &MainCiVerdict) -> String {
    static RUN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/runs/([0-9]+)").expect("static pattern"));
    let url = v.url.as_deref().filter(|u| !u.is_empty());
    let id = url.and_then(|u| RUN.captures(u)).map_or_else(|| "<id>".to_string(), |m| m[1].to_string());
    let jobs = v.failed.iter().map(|n| format!("`{n}`")).collect::<Vec<_>>().join(", ");
    let parts = [
        format!("La CI del push su main è rossa sul commit `{}` («{}»).", c.sha, c.subject),
        if v.failed.is_empty() { "Nessun job rosso nominato: apri il run.".into() } else { format!("Job rossi: {jobs}.") },
        url.map(|u| format!("Run: {u}")).unwrap_or_default(),
        format!(
            "Nessuna card atterrata ha questo commit sotto la sua misura: è arrivato su main da una chat o a mano. \
Ricetta fissa, parti da qui senza esplorare: \
1) `git fetch origin main` e `git merge --ff-only origin/main` nel tuo worktree; \
2) il log del run rosso: `gh run view {id} --log-failed`; \
3) ripara IN AVANTI con un commit nuovo su main (niente revert, niente force), \
consegna e la card si chiude con la CI verde."
        ),
    ];
    parts.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n\n")
}

pub fn main_red_title(sha: &str) -> String {
    format!("CI rossa su main dopo {}: riparare", js::cut(sha, 8))
}

/// The dedupe key of a commit: a second sweep finds the card it opened.
pub fn main_red_key(project_id: &str, sha: &str) -> String {
    format!("main-ci-red:{project_id}:{sha}")
}

/// One card the board owes the CI quarantine.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct QuarantineCard {
    pub key: String,
    pub title: String,
    pub description: String,
    pub bar: String,
    /// What dedupes it across entries; the key when absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
}

/// The repair card of a red the merge queue saw on independent pull requests: one per test.
fn queue_red_card(project_id: &str, q: &QueueRed) -> Got<QuarantineCard> {
    let missing = |what: &str| format!("no {what} in the queue red {}", q.id);
    let log = js::trim(q.log.as_deref().ok_or_else(|| missing("log"))?);
    let prs = q.prs.as_deref().ok_or_else(|| missing("pull requests"))?.iter().map(|n| format!("#{n}")).collect::<Vec<_>>().join(", ");
    let runners = q.runners.as_deref().ok_or_else(|| missing("runners"))?.join(", ");
    let only = match q.only_on.as_deref() {
        None => "È rosso su tipi di runner diversi.".to_string(),
        Some(kind) => {
            let where_ = match kind {
                "self-hosted" => "sui runner nostri",
                "github-hosted" => "sui runner di GitHub",
                "pc" => "sui runner del PC",
                _ => return Err(format!("unknown runner kind in the queue red {}: {kind}", q.id)),
            };
            format!("**Cade solo su un tipo di runner:** nei gruppi letti è rosso solo {where_}.")
        }
    };
    let parts = [
        format!("`{}` è rosso nella merge queue su PR indipendenti che non lo toccano. PR colpite: {prs}.", q.id),
        only,
        format!("Runner: {runners}."),
        "Non è ripetuto né risparmiato: blocca ancora. Le card colpite restano approvate e le loro PR rientrano in coda quando questa card è chiusa con la cura su main.".into(),
        format!("Run: {}", q.url.as_deref().unwrap_or("undefined")),
        "Log del rosso:".into(),
        "```".into(),
        log.into(),
        "```".into(),
    ];
    Ok(QuarantineCard {
        key: format!("ci-queue-red:{project_id}:{}:{}", q.id, q.since),
        fingerprint: Some(format!("ci-queue-red:{project_id}:{}", q.id)),
        title: format!("Riparare il rosso della merge queue: {}", q.id.rsplit('/').next().unwrap_or_default()),
        description: parts.join("\n\n"),
        bar: format!("La causa del rosso di `{}` è rimossa (non ripetuta né saltata) e la cura è su main.", q.id),
    })
}

/// One card per entry, one per red of the merge queue, and one per day while the cap is crossed. An error when
/// an entry is not whole: no card is opened from half a state.
pub fn quarantine_cards(project_id: &str, state: Option<&str>, now: i64) -> Got<Vec<QuarantineCard>> {
    let entries = quarantine_entries(state);
    let mut cards = Vec::new();
    for e in &entries {
        let since = js::date_parse(&e.since).ok_or("Invalid Date")?;
        let deadline = js::cut(&iso_time(since + MAX_AGE_DAYS * DAY_MS), 10);
        let log = js::trim(e.log.as_deref().ok_or_else(|| format!("no log in the quarantine entry {}", e.id))?);
        let cause = if e.cause.as_deref() == Some("flaky") {
            "rosso e poi verde sullo stesso commit di main (instabile)"
        } else {
            "rosso, verde e di nuovo rosso su commit di main che non lo toccano (intermittente)"
        };
        let run = match e.run.as_deref().filter(|r| !r.is_empty()) {
            Some(run) => format!("Run: {run} (commit `{}`)", js::cut(e.sha.as_deref().ok_or_else(|| format!("no commit in the quarantine entry {}", e.id))?, 10)),
            None => String::new(),
        };
        let parts = [
            format!("`{}` è in quarantena dal {}: {cause}.", e.id, js::cut(&e.since, 10)),
            format!("Proprietario: {}.", e.owner.as_deref().unwrap_or("nessuno in CODEOWNERS, da assegnare")),
            format!("Sulle PR gira con fino a 3 tentativi: rosso 3 volte su 3 blocca. Esce da sola dopo {RELEASE_AFTER_GREENS} run verdi di fila su main (anche quella giornaliera); oltre il {deadline} la CI di main diventa rossa."),
            run,
            "Log del rosso:".into(),
            "```".into(),
            log.into(),
            "```".into(),
        ];
        cards.push(QuarantineCard {
            key: format!("ci-quarantine:{project_id}:{}:{}", e.id, e.since),
            title: format!("Riparare il rosso messo in quarantena: {} (entro il {deadline})", e.id.rsplit('/').next().unwrap_or_default()),
            description: parts.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n\n"),
            bar: format!("`{}` verde in modo stabile: la causa del rosso è rimossa e il file esce dalla quarantena.", e.id),
            fingerprint: None,
        });
    }
    let reds = queue_reds(state);
    for q in &reds {
        cards.push(queue_red_card(project_id, q)?);
    }
    for (q, text) in queue_alarms(&reds, now) {
        cards.push(QuarantineCard {
            key: format!("ci-queue-red-stuck:{project_id}:{}:{}", q.id, q.since),
            title: format!("Merge queue ferma da oltre {MAX_HOLD_HOURS} ore: {}", q.id.rsplit('/').next().unwrap_or_default()),
            description: format!("{text}. Le PR che hanno aspettato {MAX_HOLD_HOURS} ore tornano giudicate come le altre. Guarda perché la cura non avanza: la sua card, la sua PR, il suo gruppo di merge."),
            bar: format!("La cura di `{}` è su main, o una persona ha deciso cosa fare del rosso.", q.id),
            fingerprint: None,
        });
    }
    let alarms = quarantine_alarms(&entries, now);
    if !alarms.is_empty() {
        cards.push(QuarantineCard {
            key: format!("ci-quarantine-alarm:{project_id}:{}", js::cut(&iso_time(now), 10)),
            title: "Quarantena della CI oltre il tetto: riparare i rossi nascosti".into(),
            description: alarms.iter().map(|a| format!("- {a}")).collect::<Vec<_>>().join("\n"),
            bar: "Nessun allarme da `bun run scripts/ci-quarantine.ts alarms` sullo stato del ramo ci-state.".into(),
            fingerprint: None,
        });
    }
    Ok(cards)
}

/// The real port: git for the commits, `gh` for the push runs of ci.yml.
pub struct RealMainCi {
    repo_path: String,
    git: Arc<dyn Git>,
    github: Arc<dyn GithubPort>,
    spawn: Arc<dyn Spawn>,
    repo_name: Mutex<Option<String>>,
}

impl RealMainCi {
    pub fn new(repo_path: &str, git: Arc<dyn Git>, github: Arc<dyn GithubPort>, spawn: Arc<dyn Spawn>) -> Self {
        Self { repo_path: repo_path.into(), git, github, spawn, repo_name: Mutex::new(None) }
    }

    async fn git(&self, args: &[&str]) -> GitOutput {
        self.git.run(&self.repo_path, args, GIT_TIMEOUT_MS, &[("GIT_TERMINAL_PROMPT", "0")]).await
    }

    async fn repo(&self) -> Option<String> {
        let known = self.repo_name.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if known.is_some() {
            return known;
        }
        let name = self.github.repo(&self.repo_path).await.ok().filter(|n| !n.is_empty());
        self.repo_name.lock().unwrap_or_else(|p| p.into_inner()).clone_from(&name);
        name
    }

    async fn api(&self, path: &str) -> Option<Value> {
        let r = conditional_api(path, &self.repo_path, &*self.spawn).await;
        (r.code == 0).then(|| serde_json::from_str(&r.out).ok()).flatten().filter(|v: &Value| !v.is_null())
    }

    /// Best-effort: `None` on anything short of the report in hand.
    async fn junit_failures(&self, run_id: &str) -> Option<Vec<String>> {
        let dir = TempDir::new("main-ci-junit-").ok()?;
        let path = dir.path().to_string_lossy().into_owned();
        let r = self.spawn.run(&argv(&["gh", "run", "download", run_id, "-n", JUNIT_ARTIFACT, "-D", &path]), &self.repo_path, CALL_TIMEOUT_MS).await;
        if r.code != 0 {
            return None;
        }
        let xml = std::fs::read(Path::new(&path).join(JUNIT_FILE)).ok()?;
        Some(failing_test_names(&String::from_utf8_lossy(&xml)))
    }
}

#[async_trait]
impl MainCiPort for RealMainCi {
    async fn recent(&self) -> Got<Vec<MainCiCommit>> {
        // A failed fetch reads the copy this machine has: stale, never wrong.
        let work = work_branch::of(Path::new(&self.repo_path));
        self.git(&["fetch", "--quiet", "origin", &work]).await;
        let r = self.git(&["log", "--first-parent", "-n", "10", "--since=24 hours ago", "--format=%H%x09%ct%x09%s", &format!("origin/{work}")]).await;
        if r.code != 0 {
            return Ok(Vec::new());
        }
        Ok(r.stdout
            .split('\n')
            .filter(|l| !l.is_empty())
            .map(|line| {
                let mut fields = line.splitn(3, '\t');
                let mut next = || fields.next().unwrap_or_default().to_string();
                let (sha, at, subject) = (next(), js::number(&next()), next());
                MainCiCommit { sha, subject, at: if at.is_nan() { 0.0 } else { at } }
            })
            .collect())
    }

    async fn verdict(&self, sha: &str) -> Got<MainCiVerdict> {
        let pending = |url| Ok(MainCiVerdict::new(MainCiState::Pending, url));
        // GitHub unreachable is not an answer: asked again.
        let Some(name) = self.repo().await else { return pending(None) };
        let Some(listed) = self.api(&format!("repos/{name}/actions/runs?head_sha={sha}&event=push&branch=main&per_page=20")).await else { return pending(None) };
        let of_ci = |r: &&Value| r["path"].as_str().is_some_and(|p| p.strip_prefix(CI_CONFIG_PATH).is_some_and(|rest| rest.is_empty() || rest.starts_with('@')));
        let runs = listed["workflow_runs"].as_array().map(Vec::as_slice).unwrap_or_default();
        let latest = runs.iter().filter(of_ci).reduce(|best, r| if js::number_of(r.get("id")) > js::number_of(best.get("id")) { r } else { best });
        let Some(run) = latest else { return Ok(MainCiVerdict::default()) };
        let url = run["html_url"].as_str().map(str::to_string);
        if run["status"] != "completed" {
            return pending(url);
        }
        match run["conclusion"].as_str() {
            Some("success") => return Ok(MainCiVerdict::new(MainCiState::Pass, url)),
            Some("failure" | "timed_out") => {}
            // Cancelled or skipped: no verdict.
            _ => return Ok(MainCiVerdict::new(MainCiState::None, url)),
        }
        let id = js::show(run.get("id"));
        let jobs = self.api(&format!("repos/{name}/actions/runs/{id}/jobs?filter=latest&per_page=100")).await.unwrap_or_default();
        let red = |j: &&Value| j["conclusion"] == "failure" || j["conclusion"] == "timed_out";
        let failed = jobs["jobs"].as_array().map(|jobs| jobs.iter().filter(red).map(|j| js::show(j.get("name"))).collect()).unwrap_or_default();
        let failed_tests = self.junit_failures(&id).await.filter(|tests| !tests.is_empty());
        Ok(MainCiVerdict { state: MainCiState::Fail, failed, url, failed_tests })
    }

    async fn enters_at(&self, commit: &str, sha: &str) -> Got<bool> {
        // A commit this clone does not have is "not this one" too.
        if self.git(&["merge-base", "--is-ancestor", commit, sha]).await.code != 0 {
            return Ok(false);
        }
        Ok(self.git(&["merge-base", "--is-ancestor", commit, &format!("{sha}^1")]).await.code == 1)
    }

    async fn quarantine(&self) -> Got<Option<String>> {
        // By its own ref, never `FETCH_HEAD`: another fetch of the checkout in between rewrites that one.
        if self.git(&["fetch", "--quiet", "origin", "+refs/heads/ci-state:refs/remotes/origin/ci-state"]).await.code != 0 {
            return Ok(None);
        }
        let r = self.git(&["show", "origin/ci-state:quarantine.json"]).await;
        Ok((r.code == 0).then_some(r.stdout))
    }

    async fn nightly(&self) -> Got<Option<String>> {
        if self.git(&["fetch", "--quiet", "origin", "+refs/heads/ci-state:refs/remotes/origin/ci-state"]).await.code != 0 {
            return Ok(None);
        }
        let r = self.git(&["show", "origin/ci-state:nightly-red.json"]).await;
        Ok((r.code == 0).then_some(r.stdout))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_red_of_the_merge_queue_has_one_repair_card_deduped_by_test() {
        let state = r#"{"queue":[{"id":"scripts/a.test.ts","since":"2026-12-26T11:00:00.000Z","url":"u","log":" boom\n","prs":[5745,5753],"runners":["mac-1"],"onlyOn":"self-hosted"}]}"#;
        let cards = quarantine_cards("p", Some(state), 0).unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].key, "ci-queue-red:p:scripts/a.test.ts:2026-12-26T11:00:00.000Z");
        assert_eq!(cards[0].fingerprint.as_deref(), Some("ci-queue-red:p:scripts/a.test.ts"));
        assert!(cards[0].description.contains("#5745, #5753"));
        assert!(cards[0].description.contains("rosso solo sui runner nostri"));
        assert!(cards[0].description.contains("```\n\nboom\n\n```"));
    }
}
