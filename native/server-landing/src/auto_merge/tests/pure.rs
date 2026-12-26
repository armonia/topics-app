use std::collections::HashSet;

use super::world::World;
use crate::auto_merge::*;
use crate::ports::*;

#[test]
fn only_a_land_with_nothing_to_do_leaves_the_card_closed() {
    let none = FalloutContext::default();
    assert_eq!(land_fallout(Some(LandSkipCode::NoBranch), &none).status, None);
    assert_eq!(land_fallout(None, &none).status, Some(CardStatus::Review));
    let gone = |context: &FalloutContext| land_fallout(Some(LandSkipCode::BranchMissing), context).status;
    // Nobody looked, a commit was delivered, a branch was carried elsewhere: all stay open.
    assert_eq!(gone(&none), Some(CardStatus::Review));
    assert_eq!(gone(&FalloutContext { delivery_commit: Some(Some("abc".into())), ..FalloutContext::default() }), Some(CardStatus::Review));
    assert_eq!(gone(&FalloutContext { delivery_commit: Some(None), prior_branch: Some("x".into()), reason: None }), Some(CardStatus::Review));
    assert_eq!(gone(&FalloutContext { delivery_commit: Some(None), ..FalloutContext::default() }), None);
}

#[test]
fn an_agent_is_woken_only_when_its_branch_is_what_is_wrong() {
    let none = FalloutContext::default();
    for code in [LandSkipCode::ForeignCommits, LandSkipCode::Attribution, LandSkipCode::RealignGatesRed, LandSkipCode::MergeGroupRed] {
        let fallout = land_fallout(Some(code), &none);
        assert!(fallout.status == Some(CardStatus::InProgress) && fallout.resume.is_some());
    }
    for code in [LandSkipCode::RealignGatesUnmeasured, LandSkipCode::BaseUnrefreshed, LandSkipCode::DirtyCheckout, LandSkipCode::NotAsMeasured] {
        assert_eq!(land_fallout(Some(code), &none).resume, None);
    }
}

#[test]
fn a_worktree_nobody_could_read_is_not_clean() {
    let probe = |world: World| worktree_dirt_probe(&world, &world, "/w").expect("a probe");
    assert!(probe(World::default()).ok);
    assert!(!probe(World::default().answers("status", 128, "")).ok);
    assert!(!probe(World { git_breaks: Some("status"), ..World::default() }).ok);
    let lost = probe(World { registration_lost: true, ..World::default() });
    assert!(!lost.ok && lost.unregistered);
    let bare = World { no_git: true, ..World::default() };
    let asked = bare.asked.clone();
    assert!(probe(bare).no_git && asked.lock().expect("git log").is_empty());
}

#[test]
fn a_patch_is_the_same_whatever_a_replay_renumbers() {
    let diff = |blob: &str, line: &str| format!("diff --git a/x.ts b/x.ts\nindex {blob}\n@@ -{line} @@\n-a\n+b\n");
    assert_eq!(normalize_patch(&diff("1..2", "1,2 +1,2")), normalize_patch(&diff("3..4", "9,2 +9,2")));
    assert_eq!(normalize_patch(""), None);
    assert_eq!(normalize_patch("diff --git a/scripts/bloat-baseline.json b/scripts/bloat-baseline.json\n+1\n"), None);
}

#[test]
fn a_gate_that_could_not_measure_is_never_green() {
    let root = std::env::temp_dir().join(format!("gates-{}", std::process::id()));
    std::fs::create_dir_all(root.join("node_modules")).expect("a folder");
    std::fs::write(root.join("package.json"), r#"{"scripts":{"gates:fast":"x"}}"#).expect("a package");
    let cwd = root.to_string_lossy().into_owned();
    let installed = InstallOutcome { timed_out: false, ok: Some(1), attempted: Some(1) };
    let run = |code, text: &'static str, install: Answer<InstallOutcome>| {
        run_static_gates(&cwd, &|_, _| Ok(Output { code, stdout: text.into(), stderr: String::new() }), &|_| install.clone()).expect("a verdict").map(|v| v.kind)
    };
    assert_eq!(run(0, "", Ok(installed)), None);
    assert_eq!(run(1, "one error", Ok(installed)), Some(GateKind::Red));
    for (code, text) in [(124, ""), (1, "Unknown command")] {
        assert_eq!(run(code, text, Ok(installed)), Some(GateKind::Unmeasured));
    }
    for install in [Ok(InstallOutcome { timed_out: true, ..installed }), Ok(InstallOutcome { ok: Some(0), ..installed }), Err(Thrown("x".into()))] {
        assert_eq!(run(0, "", install), Some(GateKind::Unmeasured));
    }
    std::fs::remove_dir_all(root.join("node_modules")).expect("no dependencies");
    assert_eq!(run(0, "", Ok(installed)), Some(GateKind::Unmeasured));
    std::fs::remove_dir_all(&root).expect("the folder goes");
}

#[test]
fn what_a_person_must_see_is_told_by_place() {
    // A pattern that did not compile would be a protection lost in silence.
    assert_eq!(crate::auto_merge::places::GENERIC_PLACES.len(), 11);
    let place = |path: &str| person_place(path, &[]);
    for (path, why) in [
        ("client/src/App.TSX", "interface"),
        ("README.md", "public text"),
        ("a/node_modules/x.js", "dependencies"),
        (".gitattributes", "the judge"),
        ("deploy/docker-compose.prod.yml", "release or infrastructure"),
        ("server/services/web-push.ts", "reaches a person"),
        ("server/share/link.ts", "reaches a person"),
        ("server/oauth.ts", "security or money"),
        ("server/services/billing/x.ts", "security or money"),
        ("native/Cargo.lock", "dependencies or runner"),
        (".github/workflows/ci.test.ts", "the judge"),
        ("ci/Jenkinsfile", "the judge"),
        ("e2e/a-snapshots/x.png", "the judge"),
    ] {
        assert_eq!(place(path).as_deref(), Some(why), "{path}");
    }
    for path in ["server/a.ts", "shared/x.ts", "server/authors.ts", "server/auth.test.ts", "server/db/migrations/1.sql", "docs/a.md"] {
        assert_eq!(place(path), None, "{path}");
    }
    let board = [PersonPath { pattern: "site/**".into(), why: "the public site".into() }];
    assert_eq!(person_place("site/a/b.md", &board).as_deref(), Some("the public site"));
}

#[test]
fn one_judged_file_makes_the_delivery_a_persons() {
    let files = ["server/a.ts".to_owned(), "tests/setup.test.ts".to_owned()];
    assert_eq!(classify_delivery(&files, &HashSet::new(), &[]).tier, DeliveryTier::Alone);
    let reading = classify_delivery(&files, &HashSet::from([files[1].clone()]), &[]);
    assert_eq!((reading.tier, reading.files), (DeliveryTier::Person, vec![files[1].clone()]));
}
