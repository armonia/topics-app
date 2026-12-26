//! The step on real repositories: a delivery and a main that moved apart.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Value};

use super::*;

#[derive(Default)]
struct State {
    card: ConflictCard,
    log: HashMap<String, Vec<LogRow>>,
    said: Vec<String>,
    tick: usize,
}

struct Fake {
    root: PathBuf,
    state: Mutex<State>,
}

fn run(cwd: &Path, args: &[&str]) -> GitOut {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap();
    GitOut { code: out.status.code().unwrap_or(-1), stdout: String::from_utf8_lossy(&out.stdout).into(), stderr: String::from_utf8_lossy(&out.stderr).into() }
}

#[async_trait]
impl ConflictHost for Fake {
    async fn git(&self, cwd: &str, args: Vec<String>, _span: Span) -> GitOut {
        run(Path::new(cwd), &args.iter().map(String::as_str).collect::<Vec<_>>())
    }
    fn card(&self, _: &str) -> Option<ConflictCard> {
        Some(self.state.lock().unwrap().card.clone())
    }
    fn repo_of(&self, _: &str) -> Option<String> {
        Some(self.root.join("repo").to_string_lossy().into_owned())
    }
    fn scratch_dir(&self) -> Result<PathBuf, String> {
        Ok(self.root.join("scratch"))
    }
    async fn regenerate(&self, cwd: &str) -> bool {
        std::fs::write(Path::new(cwd).join(MIGRATIONS_MANIFEST), "a\nb\nc\n").is_ok()
    }
    fn normalize_patch(&self, diff: &str) -> Option<String> {
        Some(diff.lines().filter(|l| !l.starts_with("index ")).map(|l| if l.starts_with("@@") { "@@" } else { l }).collect::<Vec<_>>().join("\n"))
    }
    fn log_rows(&self, _: &str, step: &str) -> Vec<LogRow> {
        self.state.lock().unwrap().log.get(step).cloned().unwrap_or_default()
    }
    fn log(&self, _: &str, step: &str, owner: Option<&str>, quote: &str) {
        let mut state = self.state.lock().unwrap();
        state.tick += 1;
        let row = LogRow { owner: owner.map(str::to_string), quote: Some(quote.to_string()), at: format!("2000-01-01T00:00:{:02}Z", state.tick) };
        state.log.entry(step.to_string()).or_default().push(row);
    }
    fn mark_for_person(&self, _: &str, _: &str) {}
    fn review_ok(&self, _: &str) -> Option<String> {
        None
    }
    fn set_review_ok(&self, _: &str, _: &str) {}
    fn card_of_commit(&self, _: &str) -> Option<(String, String)> {
        None
    }
    fn set_land_intent(&self, _: &str, who: Option<&str>) {
        self.state.lock().unwrap().card.land_intent = who.map(str::to_string);
    }
    fn say(&self, _: &str, content: &str, _: Option<&str>) {
        self.state.lock().unwrap().said.push(content.to_string());
    }
    fn set_delivery_branch(&self, _: &str, _: &str) {}
    fn capture(&self, _: &str) {}
    async fn switch_branch(&self, _: &str, _: &str) {}
    fn on_node(&self, _: &str) -> bool {
        false
    }
    fn is_person_word(&self, comment: &Value) -> bool {
        comment["author"] == "user" && comment["kind"] == "comment"
    }
    fn github(&self) -> Option<Arc<dyn GithubPort>> {
        None
    }
}

fn commit(repo: &Path, file: &str, content: &str, message: &str) -> String {
    let path = repo.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, content).unwrap();
    run(repo, &["add", "-A"]);
    run(repo, &["commit", "-q", "-m", message]);
    run(repo, &["rev-parse", "HEAD"]).stdout.trim().to_string()
}

/// A published branch `topics/x` and a main that changed `file` after it left.
fn world(name: &str, file: &str) -> (Arc<Fake>, Conflicts, PathBuf) {
    let root = std::env::temp_dir().join(format!("topics-conflict-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    run(&root, &["init", "-q", "--bare", "origin.git"]);
    run(&repo, &["init", "-q"]);
    run(&repo, &["remote", "add", "origin", "../origin.git"]);
    for (key, value) in [("user.name", "t"), ("user.email", "t@example.invalid")] {
        run(&repo, &["config", key, value]);
    }
    commit(&repo, file, "a\n", "base");
    commit(&repo, "scripts/gen-migrations-manifest.ts", "", "script");
    run(&repo, &["push", "-q", "origin", "main"]);
    run(&repo, &["switch", "-q", "-c", "topics/x"]);
    let delivered = commit(&repo, file, "a\nmine\n", "mine");
    run(&repo, &["push", "-q", "origin", "topics/x"]);
    run(&repo, &["switch", "-q", "main"]);
    commit(&repo, file, "a\ntheirs\n", "their change (card 0badc0de)");
    run(&repo, &["push", "-q", "origin", "main"]);
    let card = ConflictCard {
        id: "11111111-card".into(),
        status: "review".into(),
        delivery_branch: Some("topics/x".into()),
        delivery_commit: Some(delivered),
        land_intent: Some("human".into()),
        land_intent_at: Some("2000-01-01T00:00:00Z".into()),
        ..ConflictCard::default()
    };
    let host = Arc::new(Fake { root: root.clone(), state: Mutex::new(State { card, ..State::default() }) });
    (host.clone(), Conflicts::new(host), root)
}

async fn send(step: &Conflicts) -> Box<SendBack> {
    match step.plan("t", Vec::new(), false).await {
        Plan::Send(send) => send,
        other => panic!("expected a send back, got {other:?}"),
    }
}

/// @covers KANBAN-RECON-07
#[tokio::test]
async fn a_conflict_goes_back_with_files_cards_and_a_new_branch_and_stops_at_the_cap() {
    let (host, step, root) = world("cap", "src/lib.txt");
    let first = send(&step).await;
    for part in ["- src/lib.txt", "card 0badc0de", "`topics/x-r2`"] {
        assert!(first.message.contains(part), "{part} missing in {}", first.message);
    }
    for _ in 0..MAX_CONFLICT_ROUNDS {
        step.sent(&*send(&step).await).await;
    }
    assert_eq!(step.redone_branch("t", "topics/x"), "topics/x-r2");
    assert!(matches!(step.plan("t", Vec::new(), false).await, Plan::Exhausted));
    assert!(matches!(step.plan("t", Vec::new(), false).await, Plan::Exhausted));
    assert_eq!(host.state.lock().unwrap().said.len(), 1, "the cap is said once");
    // A person's word starts the count again.
    host.state.lock().unwrap().card.comments = vec![json!({"author": "user", "kind": "comment", "createdAt": "2001-01-01T00:00:00Z"})];
    send(&step).await;
    let _ = std::fs::remove_dir_all(root);
}

/// @covers KANBAN-RECON-07
#[tokio::test]
async fn a_conflict_on_the_generated_list_alone_is_cured_without_an_agent() {
    let (host, step, root) = world("manifest", MIGRATIONS_MANIFEST);
    let before = host.state.lock().unwrap().card.delivery_commit.clone().unwrap();
    assert!(matches!(step.plan("t", Vec::new(), false).await, Plan::Refreshed));
    let repo = root.join("repo");
    let head = run(&repo, &["rev-parse", "topics/x"]).stdout;
    assert_ne!(head.trim(), before);
    assert_eq!(run(&repo, &["rev-parse", "origin/topics/x"]).stdout, head, "published with a plain push");
    assert_eq!(run(&repo, &["merge-base", "--is-ancestor", "main", "topics/x"]).code, 0);
    assert!(host.state.lock().unwrap().said[0].contains("senza un turno di agente")); // allow-italian: the note on the card
    let _ = std::fs::remove_dir_all(root);
}

/// @covers KANBAN-RECON-07
#[tokio::test]
async fn the_yes_to_the_land_survives_only_an_identical_redo() {
    // (name, where the branch is redone from, content, is the yes kept)
    for (name, from, redone, kept) in [("same", "main~1", "a\nmine\n", true), ("other", "main", "a\ntheirs\nsomething else\n", false)] {
        let (host, step, root) = world(name, "src/lib.txt");
        step.sent(&*send(&step).await).await;
        assert_eq!(host.state.lock().unwrap().card.land_intent, None);
        let repo = root.join("repo");
        run(&repo, &["switch", "-q", "-c", "topics/x-r2", from]);
        let fresh = commit(&repo, "src/lib.txt", redone, "mine again");
        host.state.lock().unwrap().card.delivery_commit = Some(fresh);
        assert!(step.settle("t").await);
        assert_eq!(host.state.lock().unwrap().card.land_intent.is_some(), kept, "{name}");
        assert!(!step.settle("t").await, "once per delivered commit");
        let _ = std::fs::remove_dir_all(root);
    }
}
