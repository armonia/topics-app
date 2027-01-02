//! A chat deleted where the system has no Trash: its files wait for a person in Topics' own.
//!
//! @covers CHAT-DELETE-01, WORKTREE-09

use super::*;

#[tokio::test(flavor = "multi_thread")]
async fn where_there_is_no_trash_the_files_wait_in_one_entry_and_the_token_is_gone() {
    let f = fixture("own-trash").await;
    let trash = f.app.ctx.home.join("removed-folders");
    let token_file = file(session_token::session_token_path(&f.app.ctx.home, "topic:gone"), "TOKEN-never-in-a-trash");
    let shown = f.survey().await;
    assert_eq!((&shown["trash"], &shown["ownTrash"]), (&json!(false), &json!(true)));
    assert!(!trash.exists(), "asking writes nothing");
    f.delete().await;

    let entries = wt::own_trash_entries(&trash);
    assert_eq!(entries.len(), 1, "{entries:?}");
    let entry = &entries[0].1;
    assert_eq!((entry.chat.as_deref(), entry.title.as_deref()), (Some("gone"), Some("gone")));
    let went: Vec<&PathBuf> = f.transcripts.iter().chain([&f.mine, &f.shot, &f.topic_memory]).collect();
    assert!(went.iter().all(|path| !path.exists()) && !token_file.exists());
    let folder = trash.join(&entry.id).join("folder");
    let inside: Vec<PathBuf> = std::fs::read_dir(&folder).expect("folder").map(|found| found.expect("entry").path()).collect();
    assert_eq!(inside.len(), entry.contents.len());
    for path in inside.iter().filter(|path| path.is_file()) {
        assert!(!std::fs::read_to_string(path).expect("text").contains("TOKEN-never"), "{path:?} is the token");
    }

    assert_eq!(wt::restore_own_trash(&trash, &entry.id, js::now_ms()), Ok(Some(PathBuf::new())));
    assert!(went.iter().all(|path| path.exists()), "every file is back");
    assert_eq!(std::fs::read_to_string(&f.mine).expect("text"), f.secret);
    assert!(!token_file.exists() && wt::own_trash_entries(&trash).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_deletion_tried_again_goes_on_in_the_same_entry() {
    let f = fixture("own-trash-again").await;
    let index = file(f.app.ctx.home.join("sessions/sessions.json"), "{ not json");
    let token = f.preview().await["token"].clone();
    assert_eq!(f.remove(json!({ "token": token })).await.0, 500);
    std::fs::write(index, "{}").expect("index");
    // Written again meanwhile: the second try has something of its own to move.
    file(f.topic_memory.clone(), "second");
    f.delete().await;
    let entries = wt::own_trash_entries(&f.app.ctx.home.join("removed-folders"));
    assert_eq!(entries.len(), 1, "{entries:?}");
    let memories = entries[0].1.contents.iter().filter(|held| Path::new(&held.from).ends_with("memory/gone.md")).count();
    assert_eq!(memories, 2);
}
