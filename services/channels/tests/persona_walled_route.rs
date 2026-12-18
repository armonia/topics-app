//! The persona route of Topics answers for guests too (`walled=1`), and an older Topics sends the profile layer, which
//! is USER.md with the owner's personal data (13/12: tax code and home address in every guest turn). The engine keeps
//! the identity layer only for a guest, whatever the route sends.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;

use jarvis_channels::engine::{AgentCfg, Turn, identity};
use jarvis_channels::turn::Meta;

fn turn<'a>(key: &'a str, chat_type: &'a str, meta: &'a Meta) -> Turn<'a> {
    Turn { id: 7, key, channel: "whatsapp", chat: "g", thread: None, chat_type, text: "", meta }
}

#[test]
fn a_guest_never_gets_the_profile_layer_from_topics() {
    // a fake Topics that always answers with the profile and the identity, as the route did before 13/12
    let srv = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = srv.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for conn in srv.incoming().flatten() {
            let mut r = BufReader::new(conn.try_clone().unwrap());
            let mut line = String::new();
            while r.read_line(&mut line).map(|n| n > 0).unwrap_or(false) && line != "\r\n" {
                line.clear();
            }
            let body = r#"{"agent":"main","layers":[{"name":"profile","content":"profile-of-the-owner"},{"name":"identity","content":"who-the-agent-is"}],"text":""}"#;
            let mut c = conn;
            let _ = write!(c, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        }
    });
    let root = std::env::temp_dir().join(format!("jc-pwr-{}", std::process::id()));
    let data = root.join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::create_dir_all(root.join("ws")).unwrap();
    std::fs::write(data.join("engine.json"), format!("{{\"topics\": \"http://127.0.0.1:{port}\"}}")).unwrap();
    unsafe {
        std::env::set_var("JARVIS_CHANNELS_HOME", &data);
        std::env::set_var("HOME", root.join("home"));
    }
    let ag = AgentCfg { workspace: root.join("ws").display().to_string(), memory: None };

    let guest = Meta { walled: true, explicit_send_only: true, ..Default::default() };
    let g = identity(&ag, &turn("whatsapp:g", "group", &guest)).join("\n");
    assert!(g.contains("who-the-agent-is"), "the guest knows who the agent is: {g}");
    assert!(!g.contains("profile-of-the-owner"), "the profile never reaches a guest: {g}");

    let owner = Meta { owner: true, ..Default::default() };
    let o = identity(&ag, &turn("whatsapp:owner", "dm", &owner)).join("\n");
    assert!(o.contains("profile-of-the-owner") && o.contains("who-the-agent-is"), "the owner gets both: {o}");
    let _ = std::fs::remove_dir_all(&root);
}
