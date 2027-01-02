//! Which cards ask for a proof by pictures, and which of those one screenshot of
//! a public page gives (the cases of `dispatch-overflow.visual-return.test.ts`).

use topics_server_shared::services::visual_proof_ask::{asks_visual_proof, card_words, one_shot_covers};

fn asks(description: &str) -> bool {
    asks_visual_proof(&card_words(None, Some(description), None))
}

#[test]
fn a_comparison_a_branch_page_two_widths_or_a_before_after_is_not_one_shot() {
    for description in [
        "Allega le immagini di confronto della pagina sul ramo.", // allow-italian: card words
        "Foto di confronto di un ramo.",                          // allow-italian: card words
        "Screenshot prima e dopo di https://example.com/page",    // allow-italian: card words
        "Screenshot di https://example.com/page a 375 e a 1440",  // allow-italian: card words
        "Screenshot della pagina nuova",                          // allow-italian: card words
    ] {
        assert!(asks(description), "{description}");
        assert!(!one_shot_covers(description, &|_| false), "{description}");
    }
}

#[test]
fn one_shot_of_a_public_page_is_covered() {
    assert!(one_shot_covers("Screenshot di https://example.com/page", &|_| false)); // allow-italian: card words
    assert!(!one_shot_covers("Screenshot di https://localhost:3000/", &|h| h == "localhost")); // allow-italian: card words
    assert!(!asks("Rename"));
}
