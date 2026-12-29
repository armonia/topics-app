//! @covers PERMPOL-09
//! The reviewer compares folders by real place: the twin of
//! `permission-reviewer-links.test.ts`, on a junction on Windows.

use std::fs;
use std::path::Path;

use serde_json::{json, Value};
use topics_server_native_agent::guard::review::{build_review_prompt, ReviewRequest};

fn link(target: &Path, at: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, at).unwrap();
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(at).arg(target).output().unwrap().status.success());
}

/// The request block and the working folder the model is shown.
fn asked(file: &Path, cwd: &Path) -> (Value, String) {
    let prompt = build_review_prompt(&ReviewRequest {
        tool_name: "Write".into(),
        input: json!({ "file_path": file.to_str().unwrap(), "content": "x" }),
        cwd: Some(cwd.to_str().unwrap().into()),
        ..ReviewRequest::default()
    });
    let payload = prompt.split("<request>\n").nth(1).unwrap().split("\n</request>").next().unwrap();
    let folder = prompt.lines().find_map(|l| l.strip_prefix("Working folder: ")).unwrap();
    (serde_json::from_str(payload).unwrap(), folder.to_string())
}

#[test]
fn a_folder_and_its_link_are_one_place() {
    let dir = std::env::temp_dir().join(format!("review-links-{}", std::process::id()));
    fs::create_dir_all(dir.join("stored").join("work")).unwrap();
    fs::create_dir_all(dir.join("elsewhere")).unwrap();
    // The temp folder itself may sit behind a link (macOS): start from the real one.
    let shown = fs::canonicalize(&dir).unwrap();
    let root = shown.to_str().unwrap().trim_start_matches(r"\\?\");
    let root = Path::new(root);
    link(&root.join("stored"), &root.join("alias"));
    let real = root.join("stored").join("work");
    let linked = root.join("alias").join("work");
    link(&root.join("elsewhere"), &real.join("out"));

    let (request, folder) = asked(&real.join("new.rs"), &linked);
    assert_eq!(folder, real.to_str().unwrap());
    assert_eq!(request["input"]["file_path"], real.join("new.rs").to_str().unwrap());

    let (request, _) = asked(&linked.join("new.rs"), &real);
    assert_eq!(request["input"]["file_path"], real.join("new.rs").to_str().unwrap());
    assert_eq!(request["written_as"]["file_path"], linked.join("new.rs").to_str().unwrap());

    let (request, _) = asked(&real.join("out").join("new.rs"), &linked);
    assert_eq!(request["input"]["file_path"], root.join("elsewhere").join("new.rs").to_str().unwrap());

    // The links first: removing through one would empty what it points to.
    #[cfg(unix)]
    for l in [real.join("out"), root.join("alias")] {
        fs::remove_file(l).unwrap();
    }
    #[cfg(windows)]
    for l in [real.join("out"), root.join("alias")] {
        fs::remove_dir(l).unwrap();
    }
    fs::remove_dir_all(root).unwrap();
}
