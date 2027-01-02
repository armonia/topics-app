//! The preview that answers while it works (WORKTREE-25).

use std::time::Duration;

use super::*;

/// `work` and `other` hold a commit each that main lacks, `squashed` one that a
/// merged pull request put on main; every card is done.
fn three_branches(b: &Bench) -> (Value, Value) {
    let mut rows = vec![row(b, json!({}))];
    commit(&b.wt, "work.txt");
    for name in ["other", "squashed"] {
        let wt = b.root.join("app").join(name);
        sh(&b.repo, &["worktree", "add", "-q", "-b", name, &text(&wt)]);
        commit(&wt, &format!("{name}.txt"));
        rows.push(row(b, json!({ "id": name, "absPath": text(&wt), "branchName": name })));
    }
    sh(&b.repo, &["merge", "-q", "--squash", "squashed"]);
    sh(&b.repo, &["commit", "-q", "-m", "squashed (#1)"]);
    let pull = json!({ "number": 1, "mergeCommit": sh(&b.repo, &["rev-parse", "HEAD"]), "headRefOid": sh(&b.repo, &["rev-parse", "squashed"]), "intoDefault": true });
    let tasks: Value = ["w", "other", "squashed"].iter().map(|id| ((*id).to_owned(), json!({ "taskId": id, "status": "done" }))).collect::<serde_json::Map<_, _>>().into();
    (json!({ "rows": rows, "mergedPulls": { "squashed": [pull] } }), json!({ "tasks": tasks }))
}

fn planned(plan: &GcPlan) -> Vec<(String, Option<PlannedAction>)> {
    let mut all: Vec<_> = plan.entries.iter().map(|e| (e.entry.abs_path.clone(), e.planned.as_ref().map(|p| p.action))).collect();
    all.sort_by(|a, b| a.0.cmp(&b.0));
    all
}

/// @covers WORKTREE-25
#[test]
fn the_preview_asks_github_once_for_all_the_branches_of_a_repository() {
    let b = Bench::new();
    let (host, ports) = three_branches(&b);
    let host = Arc::new(scripted(&b, host));
    let runner = GcRunner::new(host.clone(), Arc::new(stand_in(ports)), b.db());
    let plan = runner.plan_worktree_gc(false).expect("a plan");
    let lookups = host.lookups.lock().expect("lookups").clone();
    assert_eq!(lookups, [format!("3 branches of {}", text(&b.repo))]);
    // The answer is used: only the squashed branch is on main.
    let of = |id: &str| plan.entries.iter().find(|e| e.entry.row_id.as_deref() == Some(id)).and_then(|e| e.planned.as_ref()).map(|p| p.action);
    assert_eq!((of("w"), of("squashed")), (Some(PlannedAction::ArchiveThenFree), Some(PlannedAction::Reap)));
}

/// @covers WORKTREE-25
#[test]
fn a_slow_preview_lists_the_folders_at_once_and_ends_in_the_same_verdicts() {
    let b = Bench::new();
    let (mut host, ports) = three_branches(&b);
    // Rows with no folder: cheap, and the list is as long as a busy machine's.
    let rows = host["rows"].as_array_mut().expect("rows");
    rows.extend((0..257).map(|n| row(&b, json!({ "id": format!("gone-{n}"), "absPath": text(&b.root.join(format!("app/gone-{n}"))), "branchName": format!("gone-{n}") }))));
    host["lookupMs"] = json!(3000);
    let runner = Arc::new(GcRunner::new(Arc::new(scripted(&b, host)), Arc::new(stand_in(ports)), b.db()));
    let spawn = |work: Box<dyn FnOnce() + Send>| {
        std::thread::spawn(work);
    };
    let started = std::time::Instant::now();
    let first = runner.plan_within(false, None, Duration::from_millis(100), spawn).expect("a first answer");
    assert!(started.elapsed() < Duration::from_millis(2500), "{:?}", started.elapsed());
    let run = first.run.expect("still working");
    assert_eq!(first.plan.entries.len(), 260);
    assert!(!first.plan.unjudged.is_empty());

    let mut last = first;
    while last.run.is_some() {
        last = runner.plan_within(false, Some(run), Duration::from_millis(500), spawn).expect("the same preview");
    }
    assert!(last.plan.unjudged.is_empty());
    assert_eq!(planned(&last.plan), planned(&runner.plan_worktree_gc(false).expect("a plan")));
}
