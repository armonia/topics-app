//! What a cloud session is told about the pictures its card asks for (the case
//! of `dispatch-overflow.visual-return.test.ts`).

use topics_server_remote_agents::cloud::session_prompt::{session_prompt, CreateRunBody};
use topics_server_shared::services::cloud_visual_proof::PROOF_DIR;

#[test]
fn a_session_is_told_how_to_send_the_pictures_back() {
    let asking = CreateRunBody {
        text: "Header".into(),
        description: Some("Allega le immagini di confronto della pagina sul ramo.".into()), // allow-italian: card words
        ..Default::default()
    };
    assert!(session_prompt(&asking, "b", "main", "").contains(PROOF_DIR));
    let other = CreateRunBody { description: Some("Rename".into()), ..asking };
    assert!(!session_prompt(&other, "b", "main", "").contains(PROOF_DIR));
}
