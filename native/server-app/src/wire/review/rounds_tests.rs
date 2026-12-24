use std::sync::atomic::{AtomicU32, Ordering};

use topics_server_review::ports::ci::{Claims, Rounds};

use super::*;

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("wire-rounds-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&path).unwrap();
        Self(topics_server_core::paths::real(&path).unwrap())
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// An app with an empty registry and no database: nothing here reads a card.
fn bare_app(root: &Path) -> Arc<App> {
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(None, []),
        home: root.join("home"),
        data_dir: root.join("data"),
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    Arc::new(App { ctx, root: root.to_path_buf(), port: 1, services: crate::Registry::default() })
}

fn red_card() -> Value {
    json!({ "status": "review", "archived": false, "checksState": "fail", "checksCommit": "abc1234567", "deliveryCommit": "abc1234567", "humanAsk": null, "failedCheck": "unit-ci" })
}

fn said(author: &str, content: &str) -> Value {
    json!({ "author": author, "kind": "comment", "content": content, "createdAt": "2026-01-01T00:00:00.000Z", "quiet": null, "origin": null })
}

fn bounced() -> Value {
    said("system", &format!("{} (giro 1 di 3).", red_bounce::RED_BOUNCE_NOTE)) // allow-italian: the words of the server's own note
}

fn red_unit() -> ci::CheckRun {
    ci::CheckRun {
        name: "unit-ci".into(),
        cmd: "github-ci:unit".into(),
        code: Some(1),
        ms: 1000,
        tail: "at server/a.ts:3\r\n(fail) adds up\r\n(fail) adds up".into(),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_red_goes_back_until_the_rounds_run_out_and_a_person_starts_them_again() {
    let host = ReviewHost::new(&bare_app(Path::new("/nowhere")));
    let first = Rounds::verdict(&host, &red_card(), &[], false);
    assert_eq!(first, ci::BounceVerdict { bounce: true, round: 1, exhausted: false });
    assert_eq!(Rounds::verdict(&host, &red_card(), &[bounced()], false).round, 2);
    assert!(!Rounds::verdict(&host, &red_card(), &[], true).bounce, "an agent is at work on it");

    let mut thread = vec![bounced(), bounced(), bounced()];
    let last = Rounds::verdict(&host, &red_card(), &thread, false);
    assert_eq!(last, ci::BounceVerdict { bounce: false, round: 0, exhausted: true });
    assert_eq!(host.bounces_since_human(&thread), host.max_auto_bounces());

    thread.push(said("user", "try again"));
    assert_eq!(host.bounces_since_human(&thread), 0);
    assert_eq!(Rounds::verdict(&host, &red_card(), &thread, false).round, 1);
}

#[tokio::test]
async fn a_word_of_a_person_is_told_from_automation() {
    let host = ReviewHost::new(&bare_app(Path::new("/nowhere")));
    assert!(host.is_person_word(&said("user", "wait for me")));
    let mut by_api = said("user", "wait for me");
    by_api["origin"] = json!("api");
    assert!(!host.is_person_word(&by_api));
    assert!(!host.is_person_word(&said("system", "wait for me")));
    assert!(!host.is_person_word(&Value::Null));
}

#[tokio::test]
async fn the_comment_on_the_checks_names_the_red_and_its_log() {
    let host = ReviewHost::new(&bare_app(Path::new("/nowhere")));
    let mut run = red_unit();
    run.extra.insert("queuedMs".into(), json!(400));
    let comment = host.checks_comment(&[run.clone()], Some("abc1234567"));
    assert!(!comment.contains("not wired"), "{comment}");
    assert!(comment.contains("`abc12345`") && comment.contains("`unit-ci`") && comment.contains("(fail) adds up"), "{comment}");
    assert!(comment.contains("in coda per lo slot"), "the queue time of a local row is kept: {comment}"); // allow-italian: board notes are written in Italian

    assert_eq!(host.fail_lines(&[run.clone()]), ["(fail) adds up"]);
    run.cmd = "bun test".into();
    assert!(host.fail_lines(&[run]).is_empty(), "only the log of the CI is read");
    let message = host.bounce_message(1, &comment, &["(fail) adds up".into()]);
    assert!(message.starts_with(red_bounce::RED_BOUNCE_NOTE) && message.contains("\n  (fail) adds up"), "{message}");
}

#[tokio::test]
async fn a_red_of_main_is_inherited_and_not_the_cards_own() {
    let host = ReviewHost::new(&bare_app(Path::new("/nowhere")));
    let failed = ["unit-ci".to_string()];
    let others = |n: i64| HashMap::from([("unit-ci".to_string(), n)]);
    assert_eq!(host.inherited_red(&failed, &["unit".into()], &others(0)).as_deref(), Some("unit-ci"));
    assert_eq!(host.inherited_red(&failed, &[], &others(2)).as_deref(), Some("unit-ci"));
    assert_eq!(host.inherited_red(&failed, &[], &others(1)), None);
    let waits = format!("{}unit-ci", host.inherited_wait());
    assert_eq!(host.inherited_check(Some(&waits)).as_deref(), Some("unit-ci"));
    assert!(!host.main_shows_red("unit-ci", &["gates".into()]));
}

#[tokio::test]
async fn the_place_of_a_file_says_who_looks_at_it() {
    let host = ReviewHost::new(&bare_app(Path::new("/nowhere")));
    assert!(host.is_person_place("client/src/App.tsx", &[]));
    assert!(!host.is_person_place("server/lib/list.ts", &[]));
    assert!(host.is_person_place("server/lib/list.ts", &[json!({ "pattern": "server/lib/**", "why": "this board" })]));
    assert!(host.is_person_place("server/lib/list.ts", &[json!({ "why": "no pattern" })]), "an unreadable rule is never a pass");
    assert_eq!(Rounds::scheduled_review_cmd(&host, "ABCDEF1234567"), "scheduled-review:abcdef12");
}

#[tokio::test]
async fn the_claims_are_the_last_words_of_the_agent() {
    let host = ReviewHost::new(&bare_app(Path::new("/nowhere")));
    let thread = [
        said("agent:abc", "The fix is already on main: 1234abcd."),
        said("user", "already on main 9999aaaa"),
        said("system", "already on main 8888bbbb"),
    ];
    let words = host.words(&thread);
    assert_eq!(words, "The fix is already on main: 1234abcd.");
    assert_eq!(host.claimed_shas(&words), ["1234abcd"]);
    assert!(host.denies_the_land(&words));
    assert!(!host.denies_the_land("Two files changed."));
    let note = Claims::note(&host, &["1234abcd".into()], 1, 2);
    assert!(note.contains("1234abcd") && note.contains("1 commit") && note.contains("2 file"), "{note}");
    // No machine to ask: it could not tell, which is not "the claim is true".
    assert_eq!(host.false_claims("/nowhere", &words).await, None);
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"]).args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn commit(dir: &Path, file: &str) -> String {
    std::fs::write(dir.join(file), "one\n").unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "-qm", file]);
    git(dir, &["rev-parse", "HEAD"])
}

#[tokio::test]
async fn a_claim_about_main_is_checked_on_the_real_main() {
    let folder = Folder::new("claims");
    let (origin, repo) = (folder.0.join("origin"), folder.0.join("repo"));
    std::fs::create_dir_all(&origin).unwrap();
    git(&origin, &["init", "-q", "-b", "main"]);
    let landed = commit(&origin, "landed.txt");
    git(&folder.0, &["clone", "-q", "origin", "repo"]);
    git(&repo, &["checkout", "-qb", "card"]);
    let own = commit(&repo, "own.txt");

    let app = bare_app(&folder.0);
    app.services.put(Arc::new(HostSystem { scratch: folder.0.join("scratch"), claude: None }));
    let host = ReviewHost::new(&app);
    let repo = repo.to_string_lossy();
    assert_eq!(host.false_claims(&repo, &format!("Already on main: {landed}")).await, Some(vec![]));
    assert_eq!(host.false_claims(&repo, &format!("Already on main: {own}")).await, Some(vec![own.clone()]));
    assert_eq!(host.since_main(&repo, &own).await, Some((1, 1)));
    assert_eq!(host.since_main(&repo, &landed).await, Some((0, 0)));
}
