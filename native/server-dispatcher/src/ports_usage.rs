//! Foreign functions used by the usage ledger (`dispatch-block-signal.ts`).

pub trait UsagePorts: Send + Sync {
    /// `daySpendSentence(block)`.
    fn day_spend_sentence(&self, day_block: &str) -> String;
}

#[cfg(any(test, feature = "fake"))]
impl UsagePorts for crate::fake::Fake {
    fn day_spend_sentence(&self, day_block: &str) -> String {
        day_block.to_string()
    }
}
