//! Which `turn-end` hook asked for one more turn, and whether it is the one that
//! closes a chat's work (HOOKS-04, CHAT-CLOSE-02).

use std::sync::Arc;

use topics_server_shared::ports::ProcessTree;
use topics_server_shared::services::lifecycle_hooks::{create_lifecycle_hooks, parse_hooks_config, HookAsker};

struct NoTree;
impl ProcessTree for NoTree {
    fn kill_process_tree(&self, _: u32) {}
}

#[test]
fn only_a_turn_end_hook_declares_the_end_of_work() {
    let raw = r#"{"hooks":[{"event":"turn-end","cmd":"a","endOfWork":true},{"event":"turn-end","cmd":"b","endOfWork":"yes"},{"event":"pre-tool","cmd":"c","endOfWork":true},{"event":"turn-end","cmd":"d","endOfWork":false}]}"#;
    let (hooks, warnings) = parse_hooks_config(Some(raw));
    assert_eq!(hooks.iter().map(|h| h.end_of_work).collect::<Vec<_>>(), [true, false, false, false]);
    assert_eq!(warnings, [
        "hooks[1] (turn-end) declares \"endOfWork\", which only a turn-end hook may use as true or false; ignored",
        "hooks[2] (pre-tool) declares \"endOfWork\", which only a turn-end hook may use as true or false; ignored",
    ]);
}

#[cfg(unix)]
#[tokio::test]
async fn the_answer_names_the_hook_that_asked() {
    let file = std::env::temp_dir().join(format!("end-of-work-{}.json", std::process::id()));
    let script = std::env::temp_dir().join(format!("look-back-{}.sh", std::process::id()));
    std::fs::write(&script, "echo '{\"decision\":\"block\",\"reason\":\"Look back.\"}'\n").unwrap();
    std::fs::write(&file, format!(r#"{{"hooks":[{{"event":"turn-end","cmd":"sh '{}' now","endOfWork":true}}]}}"#, script.display())).unwrap();
    let path = file.to_string_lossy().into_owned();
    let hooks = create_lifecycle_hooks(move || path.clone(), Arc::new(NoTree), Arc::new(|_| {}), Arc::new(|_| {}));
    assert!(hooks.declares_end_of_work());
    let answer = hooks.run("turn-end", &Default::default()).await;
    let name = script.file_name().unwrap().to_string_lossy().into_owned();
    assert_eq!((answer.continue_with.as_deref(), answer.asked_by), (Some("Look back."), Some(HookAsker { hook: name, end_of_work: true })));
    let _ = (std::fs::remove_file(&file), std::fs::remove_file(&script));
}
