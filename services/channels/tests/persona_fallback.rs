//! The fallback of the engine when Topics does not answer the persona route reads the files of the agent home. A migration
//! moves layers out of SOUL.md into RULES.md (the user's directives): the fallback must read both, or the directives
//! vanish from every turn while the route is down (23/11: five days without them).

use jarvis_channels::engine::{AgentCfg, Turn, identity};
use jarvis_channels::turn::Meta;

fn turn<'a>(key: &'a str, chat_type: &'a str, meta: &'a Meta) -> Turn<'a> {
    Turn { id: 7, key, channel: "whatsapp", chat: "g", thread: None, chat_type, text: "", meta }
}

/// @covers LOSSLESS-07
#[test]
fn the_fallback_reads_rules_after_soul_and_keeps_them_from_guests() {
    let root = std::env::temp_dir().join(format!("jc-pf-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let ws = root.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    // an engine.json that points Topics at a closed port: the route does not answer, never the real server
    let data = root.join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("engine.json"), "{\"topics\": \"http://127.0.0.1:9\"}").unwrap();
    for (f, body) in [("IDENTITY.md", "who-the-agent-is"), ("SOUL.md", "soul-text"), ("RULES.md", "rules-moved-by-migration"), ("USER.md", "who-the-user-is"), ("AGENTS.md", "machine-manual")] {
        std::fs::write(ws.join(f), body).unwrap();
    }
    unsafe {
        std::env::set_var("JARVIS_CHANNELS_HOME", &data);
        std::env::set_var("HOME", root.join("home"));
    }
    let ag = AgentCfg { workspace: ws.display().to_string(), memory: None };

    let owner = Meta { owner: true, ..Default::default() };
    let own = identity(&ag, &turn("whatsapp:owner", "dm", &owner)).join("\n");
    assert!(own.contains("rules-moved-by-migration"), "the rules reach the turn when the route is down: {own}");
    let at = |s: &str| own.find(s).unwrap_or_else(|| panic!("{s} missing: {own}"));
    assert!(at("soul-text") < at("rules-moved-by-migration") && at("rules-moved-by-migration") < at("who-the-user-is"), "RULES comes right after SOUL: {own}");
    assert!(own.contains("<RULES.md>"), "{own}");

    // the unwalled work for a group reads the same files as the owner (minus the private memory)
    let work = Meta::default();
    let w = identity(&ag, &turn("jarvis:whatsapp:g", "group", &work)).join("\n");
    assert!(w.contains("rules-moved-by-migration"), "{w}");

    // a guest inside the wall gets the identity only: rules talk about the machine like SOUL does, USER holds the
    // owner's personal data (13/12)
    let guest = Meta { walled: true, explicit_send_only: true, ..Default::default() };
    let g = identity(&ag, &turn("whatsapp:g", "group", &guest)).join("\n");
    assert!(g.contains("who-the-agent-is") && g.contains("<per-chi-lavori>"), "{g}");
    assert!(!g.contains("rules-moved-by-migration") && !g.contains("soul-text") && !g.contains("who-the-user-is"), "{g}");

    // a home without RULES.md is as before: nothing added, no empty block
    std::fs::remove_file(ws.join("RULES.md")).unwrap();
    let again = identity(&ag, &turn("whatsapp:owner", "dm", &owner)).join("\n");
    assert!(!again.contains("RULES.md") && again.contains("soul-text"), "{again}");
    let _ = std::fs::remove_dir_all(&root);
}
