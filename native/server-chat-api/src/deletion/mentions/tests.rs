//! Who means the evidence folder of one chat, among the texts that cite the
//! folder of every chat's. Same cases in `server/lib/chat-mentions.test.ts`.
//!
//! @covers CHAT-DELETE-01

use serde_json::json;

use super::*;

const A: &str = "f41d5711-685d-4801-824e-7a0f8f211ff6";
const B: &str = "8a173d19-0c2b-4c55-9b1e-2d3e4f5a6b7c";
const MEDIA: &str = "/home/ada/.topics/media";

/// Does `text`, written elsewhere, keep the file of A in this container?
fn keeps_in(container: &str, text: &str) -> bool {
    let file = PathBuf::from(format!("{MEDIA}/{container}/{A}/frames/photo-from-a-command.png"));
    let containers = ["chat-evidence", "chat-attachments"].map(|name| Path::new(MEDIA).join(name));
    let mut claims = Claims::new(std::slice::from_ref(&file), &[PathBuf::from(MEDIA)], &containers);
    claims.read(text);
    claims.shared.contains(&file)
}

fn keeps(text: &str) -> bool {
    keeps_in("chat-evidence", text)
}

#[test]
fn a_text_that_means_one_chat_keeps_its_files() {
    for text in [
        format!("ls ~/.topics/media/chat-evidence/{{{B},{A}}}/*.png"),
        format!("ls ~/.topics/media/chat-evidence/{{{}{A}}}/*.png", format!("{B},").repeat(8)),
        format!("ID={A}; open ~/.topics/media/chat-evidence/$ID/*.png"),
        format!("ID={A}; open \"~/.topics/media/chat-evidence/${{ID}}/x.png\""),
        format!("cd ~/.topics/media/chat-evidence && open {A}/*.png"),
        "ls ~/.topics/media/chat-evidence/*824e*/".to_string(),
        "ls ~/.topics/media/chat-evidence/f41d*/".to_string(),
        "ls ~/.topics/media/chat-evidence/f4*/".to_string(),
    ] {
        assert!(keeps(&text), "{text}");
        assert!(keeps(&json!([{ "input": { "command": text } }]).to_string()), "stored: {text}");
    }
}

#[test]
fn a_list_of_every_folder_keeps_nothing() {
    let list = format!("ls ~/.topics/media/chat-evidence\n{B}\n{A}\nnotes.txt\n");
    assert!(!keeps(&list));
    // As a tool result is stored: the line break after the id is not a path.
    assert!(!keeps(&json!([{ "input": { "command": "ls ~/.topics/media/chat-evidence/" }, "result": list }]).to_string()));
}

#[test]
fn a_text_about_every_chat_or_another_one_keeps_nothing() {
    for text in [
        "ls ~/.topics/media/chat-evidence/*/*.png".to_string(),
        format!("ls ~/.topics/media/chat-evidence/{{{B},notes}}/ ~/.topics/media/chat-evidence/*9b1e*/"),
        "open ~/.topics/media/chat-evidence/$ID/x.png".to_string(),
        "f'~/.topics/media/chat-evidence/{d}/x.png'".to_string(),
        "ls ~/.topics/media/chat-evidence/*a*/".to_string(),
        "ls ~/.topics/media/chat-evidence/*-*/".to_string(),
        "ls ~/.topics/media/chat-evidence/85*/".to_string(),
    ] {
        assert!(!keeps(&text), "{text}");
    }
}

#[test]
fn the_name_before_the_archive_keeps_what_was_moved() {
    for (text, kept) in [
        (format!("the shots are in ~/.topics/media/chat-evidence/{A}/"), true),
        (format!("the shots are in ~/.topics/media/chat-evidence/{A}/frames"), true),
        ("ls ~/.topics/media/chat-evidence/*824e*/".to_string(), true),
        (format!("the shots are in ~/.topics/media/chat-evidence/{B}/"), false),
    ] {
        assert_eq!(keeps_in("chat-attachments", &text), kept, "{text}");
    }
}
