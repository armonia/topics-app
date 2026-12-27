use super::world::*;
use crate::auto_merge::LandSkipCode as Code;
use crate::auto_merge::*;
use crate::ports::*;

fn merged(result: AutoMergeResult) -> Merged {
    match result {
        AutoMergeResult::Merged(merged) => merged,
        other => panic!("expected a merge, got {other:?}"),
    }
}

fn refusal(code: Code) -> Advance {
    Advance {
        ok: false,
        code: Some(code),
        files: vec!["server/a.ts".into()],
        detail: "no".into(),
        ..Advance::default()
    }
}

#[test]
fn a_clean_branch_lands_with_one_merge() {
    let (result, asked) = World::default()
        .answers("diff --name-only HEAD^1", 0, "client/a.ts\nserver.ts\n")
        .land(None);
    let merged = merged(result);
    assert!(
        merged.touched_client
            && merged.touched_server
            && !merged.touched_native
            && !merged.landed_not_live
    );
    assert_eq!(merges(&asked), 1);
    assert!(asked.contains(&format!(
        "merge --no-ff -m merge task 0123456789: a title {BRANCH}"
    )));
}

#[test]
fn the_automatic_land_merges_the_measured_commit_not_the_branch_name() {
    let (result, asked) = World::default().land(measured());
    merged(result);
    assert!(
        asked
            .iter()
            .any(|l| l.starts_with("merge --no-ff") && l.ends_with(TIP)),
        "{asked:?}"
    );
}

#[test]
fn a_base_that_could_not_be_refreshed_judges_nothing() {
    let base = LandingBase {
        reference: "origin/main".into(),
        stale: true,
        fetch_error: Some("offline".into()),
    };
    assert!(World {
        base,
        ..World::default()
    }
    .refuses(None, Code::BaseUnrefreshed)
    .contains("offline"));
}

#[test]
fn a_node_delivery_that_never_arrived_is_not_landed() {
    let unplanted = DeliverySnapshot {
        commit: Some("0".repeat(40)),
        ..DeliverySnapshot::default()
    };
    World::default().refuses(Some(unplanted), Code::DeliveryAbsent);
    World::default()
        .answers("cat-file -e aaaa", 1, "")
        .refuses(delivered(), Code::DeliveryAbsent);
}

#[test]
fn a_branch_older_than_on_origin_is_not_landed() {
    let world = World::default()
        .answers(
            "ls-remote",
            0,
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/topics/card\n",
        )
        .answers("merge-base --is-ancestor bbbb", 1, "")
        .answers("cherry", 0, "+ bbbb\n- cccc\n");
    assert!(world
        .refuses(None, Code::BranchStale)
        .contains("1 commit (bbbbbbbb)"));
}

#[test]
fn a_rebased_branch_whose_patches_are_all_here_lands() {
    let world = World::default()
        .answers("ls-remote", 0, OTHER)
        .answers("merge-base --is-ancestor bbbb", 1, "")
        .answers("cherry", 0, "- bbbb\n");
    merged(world.land(None).0);
}

#[test]
fn a_declared_branch_without_a_checkout_is_a_failure_and_no_branch_is_not() {
    let declared = Some(DeclaredDelivery {
        branch: Some(BRANCH.into()),
        ..DeclaredDelivery::default()
    });
    World {
        live: None,
        declared,
        ..World::default()
    }
    .refuses(None, Code::RepoUnresolved);
    World {
        live: None,
        ..World::default()
    }
    .refuses(None, Code::NoBranch);
}

#[test]
fn no_branch_does_not_accept_a_delivery_that_is_not_on_main() {
    World {
        live: None,
        ..World::default()
    }
    .refuses(delivered(), Code::NotOnMain);
    let declared = Some(DeclaredDelivery {
        repo_path: Some("/repo".into()),
        ..DeclaredDelivery::default()
    });
    World {
        live: None,
        declared: declared.clone(),
        ..World::default()
    }
    .refuses(delivered(), Code::NotOnMain);
    World {
        live: None,
        declared,
        on_main: true,
        ..World::default()
    }
    .refuses(delivered(), Code::NoBranch);
}

#[test]
fn nothing_to_land_is_refused_while_the_delivery_is_not_on_main() {
    let level = |world: World| world.answers("rev-list --count main..", 0, "0");
    level(World::default()).refuses(delivered(), Code::NotOnMain);
    for world in [
        World {
            on_main: true,
            ..World::default()
        },
        World {
            carried: true,
            ..World::default()
        },
    ] {
        assert!(matches!(
            level(world).land(delivered()).0,
            AutoMergeResult::Nothing { on_main: None, .. }
        ));
    }
    let proof = Some(OnMainProof {
        commit: OTHER.into(),
        repo_path: "/repo".into(),
    });
    let (result, _) = level(World {
        proof: proof.clone(),
        ..World::default()
    })
    .land(delivered());
    assert!(matches!(result, AutoMergeResult::Nothing { on_main, .. } if on_main == proof));
}

#[test]
fn a_missing_branch_closes_nothing_without_a_proof() {
    let gone = |world: World| world.answers("rev-list --count main..", 128, "");
    gone(World::default()).refuses(None, Code::BranchMissing);
    // Merged by content, but git could not list what the commit touches.
    gone(World {
        merged_status: true,
        ..World::default()
    })
    .refuses(delivered(), Code::BranchMissing);
    assert!(matches!(
        gone(World {
            land_merge: true,
            ..World::default()
        })
        .land(None)
        .0,
        AutoMergeResult::Nothing { .. }
    ));
}

#[test]
fn an_empty_title_is_never_looked_for_on_main() {
    let (service, asked, _) = World::default()
        .answers("rev-list --count main..", 128, "")
        .answers("log main", 0, OTHER)
        .service();
    let result = service.try_merge("0123456789", "  ", None);
    assert!(
        matches!(result, Ok(AutoMergeResult::Skipped(s)) if s.code == Some(Code::BranchMissing))
    );
    assert!(!asked
        .lock()
        .expect("git log")
        .iter()
        .any(|l| l.contains("--grep=")));
}

#[test]
fn work_already_on_main_is_not_merged_twice() {
    for world in [
        World {
            content_on_main: true,
            ..World::default()
        },
        World {
            content_was_on_main: true,
            ..World::default()
        },
    ] {
        let (result, asked) = world.land(None);
        assert!(matches!(result, AutoMergeResult::Nothing { .. }));
        assert_eq!(merges(&asked), 0);
    }
}

#[test]
fn the_automatic_land_publishes_only_what_was_measured() {
    let world = || World::default();
    world()
        .answers("rev-parse --verify --quiet topics/card^", 0, OTHER)
        .refuses(measured(), Code::NotAsMeasured);
    world().refuses(
        Some(DeliverySnapshot {
            branch: None,
            ..measured().expect("a delivery")
        }),
        Code::NotAsMeasured,
    );
    world().refuses(
        Some(DeliverySnapshot {
            commit: None,
            ..measured().expect("a delivery")
        }),
        Code::NotAsMeasured,
    );
    // The delivered branch is gone and the live one would land in its place.
    let other = Some(DeliverySnapshot {
        branch: Some("topics/gone".into()),
        ..measured().expect("a delivery")
    });
    world()
        .answers("rev-parse --verify --quiet topics/gone", 1, "")
        .refuses(other, Code::NotAsMeasured);
}

#[test]
fn the_automatic_land_never_realigns() {
    let (result, asked) = World::default().behind().land(measured());
    assert!(matches!(result, AutoMergeResult::Skipped(s) if s.code == Some(Code::RealignNeeded)));
    assert!(!asked.iter().any(|l| l.starts_with("merge ")), "{asked:?}");
}

#[test]
fn the_automatic_land_refuses_commits_it_cannot_call_its_own() {
    World {
        own: Some(0),
        ..World::default()
    }
    .refuses(measured(), Code::NotAsMeasured);
    World {
        own: None,
        ..World::default()
    }
    .refuses(measured(), Code::NotAsMeasured);
    World {
        own: Some(1),
        others: Some(vec!["refs/heads/x".into()]),
        ..World::default()
    }
    .answers("rev-list --count main..", 0, "3")
    .refuses(measured(), Code::NotAsMeasured);
}

#[test]
fn the_last_look_of_the_automatic_land_stops_the_merge() {
    let stop = |code| {
        Some(LastLookStop {
            code,
            reason: "archived".into(),
        })
    };
    World {
        last_look: stop(Code::AutoLandStopped),
        ..World::default()
    }
    .refuses(measured(), Code::AutoLandStopped);
    // A person's land has no last look to pass.
    merged(
        World {
            last_look: stop(Code::AutoLandStopped),
            ..World::default()
        }
        .land(delivered())
        .0,
    );
}

#[test]
fn a_branch_whose_own_commits_cannot_be_told_is_not_published() {
    let others = || Some(vec!["refs/heads/x".to_owned()]);
    World {
        others: None,
        ..World::default()
    }
    .refuses(None, Code::Unisolable);
    World {
        others: others(),
        own: None,
        ..World::default()
    }
    .refuses(None, Code::Unisolable);
    World {
        others: others(),
        own: Some(0),
        ..World::default()
    }
    .refuses(None, Code::Unisolable);
}

/// With an open, green pull request on the tip the land goes through it: never a
/// local merge in its place, never back to the agent.
#[test]
fn a_green_pull_request_lands_what_cannot_be_told_and_nothing_is_merged_here() {
    let others = || Some(vec!["refs/heads/x".to_owned()]);
    for (others, own) in [(None, None), (others(), None), (others(), Some(0))] {
        // GitHub does not take it here: refused for that, with no local merge.
        let world = World {
            others,
            own,
            green_head: Some(TIP.into()),
            ..World::default()
        }
        .answers("rev-parse --verify --quiet topics/card^{commit}", 0, TIP);
        let reason = world.refuses(None, Code::PullRequestLandFailed);
        assert!(reason.contains("solo dalla sua pull request"), "{reason}"); // allow-italian: shown on the card
    }
}

#[test]
fn a_branch_with_foreign_commits_main_lacks_is_refused_whole() {
    let mixed = || {
        World {
            others: Some(vec!["refs/heads/x".into()]),
            own: Some(1),
            ..World::default()
        }
        .answers("rev-list --count main..", 0, "2")
    };
    let foreign = mixed()
        .answers("rev-list --reverse", 0, "aaa\nbbb\n")
        .answers("rev-list --no-merges main..topics/card --stdin", 0, "aaa\n")
        .answers("diff --cached --quiet", 1, "")
        .answers("log -1 --format=%h %s", 0, "bbb the other fix\n");
    assert!(foreign
        .refuses(None, Code::ForeignCommits)
        .contains("bbb the other fix"));
    mixed()
        .answers("rev-list --reverse", 128, "")
        .refuses(None, Code::ForeignCommits);
    // The same commits, already on main by content.
    let landed = mixed()
        .answers("rev-list --reverse", 0, "aaa\nbbb\n")
        .answers("rev-list --no-merges main..topics/card --stdin", 0, "aaa\n");
    merged(landed.land(None).0);
}

#[test]
fn the_foreign_probe_never_resets_a_checkout_somebody_uses() {
    let world = World {
        others: Some(vec!["refs/heads/x".into()]),
        own: Some(1),
        ..World::default()
    }
    .answers("rev-list --count main..", 0, "2")
    .answers("rev-list --reverse", 0, "aaa\nbbb\n");
    let (_, asked) = world.land(None);
    let worktree = asked
        .iter()
        .position(|l| l == &format!("worktree add --detach /nowhere/land/id {TIP}"))
        .expect("a worktree of its own");
    let reset = asked
        .iter()
        .position(|l| l == "reset --hard HEAD")
        .expect("a reset");
    assert!(worktree < reset);
}

#[test]
fn an_unwanted_attribution_is_not_published() {
    let violations = Some(vec![AttributionViolation {
        sha: "aaa".into(),
        why: "an assistant".into(),
    }]);
    let attribution = AttributionReading {
        violations,
        new_tip: None,
    };
    assert!(World {
        attribution,
        ..World::default()
    }
    .refuses(None, Code::Attribution)
    .contains("aaa: an assistant"));
    World {
        attribution: AttributionReading::default(),
        ..World::default()
    }
    .refuses(None, Code::Unisolable);
}

#[test]
fn two_migrations_with_one_number_do_not_land() {
    let (result, asked) = World {
        migrations: Some("089 twice".into()),
        ..World::default()
    }
    .land(None);
    assert!(
        matches!(result, AutoMergeResult::Skipped(s) if s.code.is_none() && s.reason == "089 twice")
    );
    assert_eq!(merges(&asked), 0);
}

#[test]
fn a_pull_request_in_the_merge_queue_is_left_alone() {
    let hold = Some(QueueHold {
        code: Code::PullRequestWaitingCi,
        reason: "queued".into(),
        note: None,
    });
    let (result, asked) = World {
        hold,
        ..World::default()
    }
    .behind()
    .land(None);
    assert!(
        matches!(result, AutoMergeResult::Skipped(s) if s.code == Some(Code::PullRequestWaitingCi))
    );
    assert!(
        !asked
            .iter()
            .any(|l| l.starts_with("merge ") || l.starts_with("worktree add")),
        "{asked:?}"
    );
}

#[test]
fn a_branch_behind_is_realigned_and_then_lands() {
    let (result, asked) = World::default().behind().land(None);
    assert!(merged(result).realigned.is_some());
    assert!(asked
        .iter()
        .any(|l| l.starts_with("merge --no-edit -m") && l.ends_with(" main")));
}

#[test]
fn a_realign_never_folds_in_uncommitted_work() {
    let here = std::env::temp_dir();
    let listing = format!(
        "worktree {}\nHEAD aaa\nbranch refs/heads/topics/card\n",
        here.display()
    );
    let world = World {
        dirt: vec!["server/a.ts".into()],
        ..World::default()
    }
    .behind()
    .answers("worktree list", 0, &listing);
    let (result, asked) = world.land(None);
    assert!(matches!(result, AutoMergeResult::Skipped(s) if s.code == Some(Code::RealignBlocked)));
    assert!(!asked.iter().any(|l| l.starts_with("merge ")), "{asked:?}");
}

#[test]
fn a_realign_with_no_worktree_or_that_never_starts_goes_to_a_person() {
    World::default()
        .behind()
        .answers("worktree add", 1, "")
        .refuses(None, Code::RealignBlocked);
    let (result, asked) = World::default()
        .behind()
        .answers("merge --no-edit", 1, "untracked in the way")
        .land(None);
    assert!(matches!(result, AutoMergeResult::Skipped(s) if s.code == Some(Code::RealignBlocked)));
    assert!(asked.contains(&"merge --abort".to_owned()));
}

#[test]
fn a_realign_conflict_names_the_files_and_leaves_no_merge_behind() {
    let world = World::default()
        .behind()
        .answers("merge --no-edit", 1, "")
        .answers(
            "diff --diff-filter=U",
            0,
            "server/a.ts\nscripts/bloat-baseline.json\n",
        );
    let (result, asked) = world.land(None);
    let AutoMergeResult::Conflict {
        realign_conflict: Some(conflict),
        ..
    } = result
    else {
        panic!("expected a conflict")
    };
    assert_eq!(
        conflict.files,
        ["server/a.ts", "scripts/bloat-baseline.json"]
    );
    assert!(asked.contains(&"merge --abort".to_owned()) && merges(&asked) == 0);
}

#[test]
fn a_red_or_unmeasured_gate_takes_the_realign_back() {
    let gate = |kind| {
        Some(StaticGateVerdict {
            kind,
            detail: "x".into(),
        })
    };
    for (kind, code) in [
        (GateKind::Red, Code::RealignGatesRed),
        (GateKind::Unmeasured, Code::RealignGatesUnmeasured),
    ] {
        let (result, asked) = World {
            gate: gate(kind),
            ..World::default()
        }
        .behind()
        .land(None);
        assert!(matches!(result, AutoMergeResult::Skipped(s) if s.code == Some(code)));
        assert!(asked.contains(&"undo".to_owned()) && merges(&asked) == 0);
    }
}

#[test]
fn before_review_a_red_gate_leaves_the_merge_in_the_live_worktree() {
    let here = std::env::temp_dir();
    let listing = format!(
        "worktree {}\nHEAD aaa\nbranch refs/heads/topics/card\n",
        here.display()
    );
    let gate = Some(StaticGateVerdict {
        kind: GateKind::Red,
        detail: "x".into(),
    });
    let (service, asked, _) = World {
        gate,
        ..World::default()
    }
    .behind()
    .answers("worktree list", 0, &listing)
    .service();
    assert!(matches!(
        service.realign("0123456789"),
        Ok(RealignOutcome::Blocked {
            kept: true,
            unmeasured: false,
            ..
        })
    ));
    assert!(!asked.lock().expect("git log").contains(&"undo".to_owned()));
}

#[test]
fn a_realign_that_makes_two_of_the_same_number_is_taken_back() {
    let (result, asked) = World {
        migrations: Some("two".into()),
        ..World::default()
    }
    .behind()
    .land(None);
    assert!(
        matches!(result, AutoMergeResult::Skipped(s) if s.code == Some(Code::RealignMigrationCollision))
    );
    assert!(asked.contains(&"undo".to_owned()));
    let (result, asked) = World {
        spec_ids: Some("taken".into()),
        ..World::default()
    }
    .behind()
    .land(None);
    assert!(
        matches!(result, AutoMergeResult::Skipped(s) if s.code == Some(Code::RealignSpecIdCollision))
    );
    assert!(asked.contains(&"undo".to_owned()));
}

#[test]
fn a_duplicate_requirement_nobody_can_attribute_is_never_guessed() {
    let root = std::env::temp_dir().join(format!("auto-merge-{}", std::process::id()));
    std::fs::create_dir_all(root.join("openspec/specs/a")).expect("a folder");
    std::fs::write(root.join("openspec/specs/a/spec.md"), "x").expect("a spec");
    let listing = format!(
        "worktree {}\nHEAD aaa\nbranch refs/heads/topics/card\n",
        root.display()
    );
    let plans = vec![DuplicatePlan::Ambiguous {
        id: "A-01".into(),
        free_id: "A-02".into(),
    }];
    let world = World {
        plans,
        ..World::default()
    }
    .behind()
    .answers("worktree list", 0, &listing)
    .answers("merge-base aaaa", 0, OTHER)
    .answers(
        &*Box::leak(format!("diff --name-only {OTHER} {TIP} -- openspec").into_boxed_str()),
        0,
        "openspec/specs/a/spec.md\n",
    );
    let (result, asked) = world.land(None);
    std::fs::remove_dir_all(&root).expect("the folder goes");
    let AutoMergeResult::Skipped(skipped) = result else {
        panic!("expected a skip")
    };
    assert_eq!(skipped.code, Some(Code::RealignDuplicateIdAmbiguous));
    assert!(
        skipped.reason.contains("`A-02`")
            && asked.contains(&"undo".to_owned())
            && merges(&asked) == 0
    );
}

#[test]
fn origin_and_the_local_main_in_conflict_is_not_the_cards_fault() {
    let base = LandingBase {
        reference: "origin/main".into(),
        ..LandingBase::default()
    };
    let world = World {
        base,
        ..World::default()
    }
    .answers("merge --no-edit origin/main", 1, "conflict");
    let (result, asked) = world.land(None);
    assert!(matches!(result, AutoMergeResult::Skipped(s) if s.code == Some(Code::BaseDiverged)));
    assert!(asked.contains(&"merge --abort".to_owned()) && merges(&asked) == 0);
}

#[test]
fn a_conflict_is_aborted_and_goes_back_to_the_agent() {
    let (result, asked) = World::default()
        .answers("merge --no-ff", 1, "")
        .answers("diff --diff-filter=U", 0, "a.ts\nb.ts\n")
        .land(None);
    assert!(
        matches!(result, AutoMergeResult::Conflict { conflict_files: None, realign_conflict: None, merge_conflict_files: Some(files), .. } if files == ["a.ts", "b.ts"])
    );
    assert!(asked.contains(&"merge --abort".to_owned()));
}

#[test]
fn a_merge_that_failed_with_no_conflicting_file_is_nobodys_conflict() {
    let (result, asked) = World::default()
        .answers("merge --no-ff", 128, "")
        .land(None);
    assert!(matches!(result, AutoMergeResult::Skipped(s) if s.code == Some(Code::MergeFailed)));
    assert!(asked.contains(&"merge --abort".to_owned()));
}

#[test]
fn a_checkout_on_another_branch_is_never_moved() {
    let (result, asked) = World::default()
        .answers("symbolic-ref", 0, "topics/somebody")
        .land(None);
    let merged = merged(result);
    assert!(merged.landed_not_live && merged.checkout_branch == "topics/somebody");
    assert!(asked.contains(&"worktree add /nowhere/land/id main".to_owned()));
    assert!(
        !asked
            .iter()
            .any(|l| l.starts_with("checkout") || l.starts_with("stash")),
        "{asked:?}"
    );
    World::default()
        .answers("symbolic-ref", 0, "topics/somebody")
        .answers("worktree add", 1, "")
        .refuses(None, Code::WorktreeAddFailed);
}

#[test]
fn main_open_in_a_sibling_worktree_is_merged_there() {
    let world = World::default().answers("symbolic-ref", 1, "").answers(
        "worktree list",
        0,
        "worktree /repo\ndetached\n\nworktree /sibling\nbranch refs/heads/main\n",
    );
    let (result, asked) = world.land(None);
    let merged = merged(result);
    assert!(merged.landed_not_live && merged.checkout_branch == "detached HEAD");
    assert!(!asked.iter().any(|l| l.starts_with("worktree add")));
}

#[test]
fn uncommitted_work_is_photographed_before_a_land_or_nothing_moves() {
    let dirty = |world: World| world.answers("diff --cached --name-only", 0, "server/a.ts\n");
    dirty(World {
        photo: None,
        ..World::default()
    })
    .refuses(None, Code::DirtyCheckout);
    dirty(World {
        precheck: refusal(Code::DirtyOverlap),
        ..World::default()
    })
    .refuses(None, Code::DirtyOverlap);
    dirty(World {
        precheck: refusal(Code::UntrackedCollision),
        ..World::default()
    })
    .refuses(None, Code::UntrackedCollision);
    dirty(World::default())
        .answers("worktree add", 1, "")
        .refuses(None, Code::WorktreeAddFailed);
    let (result, asked) = dirty(World::default()).land(None);
    merged(result);
    assert!(asked.contains(&format!("worktree add --detach /nowhere/land/id {TIP}")));
}

#[test]
fn an_edit_or_an_untracked_file_in_the_way_is_carried_and_others_are_not() {
    let lands_elsewhere = |world: World| {
        world
            .land(None)
            .1
            .iter()
            .any(|l| l.starts_with("worktree add --detach"))
    };
    let edited = || World::default().answers("diff --name-only HEAD...", 0, "server/a.ts\n");
    assert!(lands_elsewhere(edited().answers(
        "ls-files",
        0,
        "server/a.ts\n"
    )));
    assert!(!lands_elsewhere(edited().answers(
        "ls-files",
        0,
        "notes.txt\n"
    )));
    // Git cannot say what the merge brings: every edit is in its way.
    assert!(lands_elsewhere(
        World::default()
            .answers("diff --name-only HEAD...", 128, "")
            .answers("diff --name-only", 0, "server/a.ts\n")
    ));
}

#[test]
fn a_live_folder_that_cannot_follow_says_so() {
    let world = World {
        advance: refusal(Code::DirtyOverlap),
        ..World::default()
    }
    .answers("diff --cached --name-only", 0, "server/a.ts\n");
    assert!(
        matches!(world.land(None).0, AutoMergeResult::Skipped(s) if s.code == Some(Code::DirtyOverlap))
    );
}

#[test]
fn what_github_said_is_never_answered_with_a_local_merge() {
    let failed = |reason: &str, no_local_merge, own_red| LandViaPr::Failed {
        reason: reason.into(),
        no_local_merge,
        own_red,
        conflict: false,
    };
    for (github, code) in [
        (LandViaPr::WaitingCi { pr: 7 }, Code::PullRequestWaitingCi),
        (LandViaPr::CiNotGreen { pr: 7 }, Code::PullRequestLandFailed),
        (
            LandViaPr::Queued {
                pr: 7,
                requeued: None,
            },
            Code::PullRequestWaitingCi,
        ),
        (
            LandViaPr::QueueUnknown {
                reason: "silent".into(),
            },
            Code::PullRequestWaitingCi,
        ),
        (
            failed("the queue refused", true, false),
            Code::PullRequestLandFailed,
        ),
        (failed("a red job", true, true), Code::MergeGroupRed),
        (
            failed("Merge Conflict", false, false),
            Code::PullRequestLandFailed,
        ),
        (
            failed("Pull request is Not Mergeable", false, false),
            Code::PullRequestLandFailed,
        ),
    ] {
        World {
            github,
            ..World::default()
        }
        .refuses(None, code);
    }
}

#[test]
fn a_conflict_told_by_github_names_the_files() {
    let github = LandViaPr::Failed {
        reason: "dirty".into(),
        no_local_merge: true,
        own_red: false,
        conflict: true,
    };
    let world = World {
        github,
        ..World::default()
    }
    .answers(
        "merge-tree --write-tree --name-only --no-messages origin/main",
        1,
        "tree\nserver/a.ts\n\nnoise\n",
    );
    let (result, asked) = world.land(None);
    assert!(
        matches!(result, AutoMergeResult::Conflict { conflict_files: Some(files), .. } if files == ["server/a.ts"])
    );
    assert_eq!(merges(&asked), 0);
}

#[test]
fn a_pull_request_github_cannot_use_falls_back_to_the_local_merge() {
    let odd = LandViaPr::Failed {
        reason: "auto merge is off".into(),
        no_local_merge: false,
        own_red: false,
        conflict: false,
    };
    for github in [
        LandViaPr::NoPr,
        LandViaPr::HeadDiffers,
        LandViaPr::MainAhead,
        LandViaPr::BaseDiffers,
        odd,
    ] {
        assert_eq!(
            merges(
                &World {
                    github,
                    ..World::default()
                }
                .land(None)
                .1
            ),
            1
        );
    }
    let (result, asked) = World {
        github: LandViaPr::Merged { base_moved: None },
        ..World::default()
    }
    .land(None);
    merged(result);
    assert_eq!(merges(&asked), 0);
}

#[test]
fn a_requeue_is_said_on_the_card() {
    let github = LandViaPr::Queued {
        pr: 7,
        requeued: Some(Requeued {
            attempt: 1,
            max: 2,
            why: None,
        }),
    };
    let (result, _) = World {
        github,
        ..World::default()
    }
    .land(None);
    assert!(
        matches!(result, AutoMergeResult::Skipped(s) if s.note.as_deref() == Some("back in the queue: 7"))
    );
}

#[test]
fn a_land_that_breaks_is_a_skip_and_leaves_no_merge_open() {
    let (result, asked) = World {
        git_breaks: Some("merge --no-ff"),
        ..World::default()
    }
    .land(None);
    assert!(
        matches!(result, AutoMergeResult::Skipped(s) if s.code == Some(Code::InternalError) && s.reason.ends_with("git exploded"))
    );
    assert_eq!(asked.last().map(String::as_str), Some("merge --abort"));
}

#[test]
fn a_build_that_left_no_bundle_is_never_a_success() {
    let build = |steps: Vec<(i32, Option<String>)>| {
        let (service, _, logged) = World {
            builds: steps.into(),
            ..World::default()
        }
        .service();
        let outcome = service.build_client("/repo").expect("an outcome");
        let lines = logged.lock().expect("log").len();
        (outcome.code, outcome.artifact, lines)
    };
    let broken = || Some("no index".to_owned());
    assert_eq!(build(vec![(0, None)]), (0, None, 0));
    assert_eq!(build(vec![(0, broken()), (0, None)]), (0, None, 1));
    assert_eq!(build(vec![(0, broken()), (0, broken())]), (2, broken(), 1));
    assert_eq!(build(vec![(1, None), (1, None)]), (1, None, 1));
}

#[test]
fn the_proof_by_pull_request_asks_every_branch_of_the_card() {
    let declared = Some(DeclaredDelivery {
        repo_path: Some("/repo".into()),
        branch: Some(BRANCH.into()),
        own_refs: vec!["topics/old".into()],
    });
    let (service, ..) = World {
        live: None,
        declared: declared.clone(),
        carried: true,
        ..World::default()
    }
    .service();
    assert_eq!(
        service.landed_pull_request_proof("0123456789", TIP),
        Ok(Some(BRANCH.into()))
    );
    let (service, ..) = World {
        live: None,
        declared,
        ..World::default()
    }
    .service();
    assert_eq!(
        service.landed_pull_request_proof("0123456789", TIP),
        Ok(None)
    );
    assert_eq!(
        service.land_repo_path("0123456789"),
        Ok(Some("/repo".into()))
    );
}

/// A checkout with `origin/main` and no local `main`.
fn no_local_main() -> World {
    let base = LandingBase {
        reference: "origin/main".into(),
        stale: false,
        fetch_error: None,
    };
    World {
        base,
        ..World::default()
    }
    .answers("show-ref --verify --quiet refs/heads/main", 1, "")
    .answers("symbolic-ref --short -q HEAD", 0, "work")
}

#[test]
fn a_card_in_a_checkout_with_no_local_main_waits_for_its_pull_request() {
    let world =
        no_local_main().answers("cat-file -e origin/main:scripts/unisci-se-verde.sh", 1, "");
    let (result, asked) = world.land(None);
    let AutoMergeResult::Skipped(skipped) = result else {
        panic!("expected a wait, got {result:?}")
    };
    assert_eq!(
        skipped.code,
        Some(Code::PullRequestWaitingCi),
        "{}",
        skipped.reason
    );
    assert!(
        skipped.reason.contains("origin/main") && !skipped.reason.contains("unisci-se-verde"),
        "{}",
        skipped.reason
    );
    assert_eq!(merges(&asked), 0, "{asked:?}");
    assert!(
        asked
            .iter()
            .any(|l| l == "rev-list --count origin/main..topics/card ^origin/main"),
        "{asked:?}"
    );
    assert!(
        asked.iter().any(|l| l.starts_with("worktree add --detach")),
        "{asked:?}"
    );
}

#[test]
fn a_checkout_with_no_main_anywhere_says_so() {
    World::default()
        .answers("show-ref --verify --quiet refs/heads/main", 1, "")
        .refuses(None, Code::MainMissing);
}
