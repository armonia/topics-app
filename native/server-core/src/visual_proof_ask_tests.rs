// The cases of `dispatch-overflow.visual-return.test.ts`, «what one screenshot covers».
use super::*;

fn asks(description: &str) -> bool {
    asks_visual_proof(&all_text(None, Some(description), None))
}

fn covers(description: &str) -> bool {
    one_shot_covers(&all_text(None, Some(description), None), |url| !url.starts_with("https://localhost"))
}

#[test]
fn not_a_comparison_a_branch_page_two_widths_or_a_before_after() {
    for description in [
        "Allega le immagini di confronto della pagina sul ramo.", // allow-italian: the words a card is written with
        "Foto di confronto di un ramo.", // allow-italian: the words a card is written with
        "Screenshot prima e dopo di https://example.com/page", // allow-italian: the words a card is written with
        "Screenshot di https://example.com/page a 375 e a 1440", // allow-italian: the words a card is written with
        "Screenshot della pagina nuova", // allow-italian: the words a card is written with
    ] {
        assert!(asks(description), "{description}");
        assert!(!covers(description), "{description}");
    }
}

#[test]
fn one_shot_of_a_public_page_is_covered_and_the_bar_is_read_too() {
    assert!(covers("Screenshot di https://example.com/page")); // allow-italian: the words a card is written with
    assert!(!covers("Screenshot di https://localhost:3000/")); // allow-italian: the words a card is written with
    let bar = all_text(Some("Header"), None, Some("immagini di confronto")); // allow-italian: the words a card is written with
    assert!(asks_visual_proof(&bar));
    assert!(!one_shot_covers(&bar, |_| true));
}

#[test]
fn comparison_pictures_are_a_proof_and_a_plain_timing_is_not() {
    for yes in ["comparison screenshots", "side-by-side images", "confronto visivo", "schermate di confronto"] { // allow-italian: the words a card is written with
        assert!(asks(yes), "{yes}");
    }
    assert!(!asks("il tempo prima e dopo la modifica")); // allow-italian: the words a card is written with
}
