use super::*;

#[test]
fn the_variable_turns_the_context_deduplication_off() {
    std::env::set_var("TOPICS_INLINE_CONTEXT_DEDUP", "0");
    assert!(dedup_off());
    std::env::remove_var("TOPICS_INLINE_CONTEXT_DEDUP");
    assert!(!dedup_off());
}
