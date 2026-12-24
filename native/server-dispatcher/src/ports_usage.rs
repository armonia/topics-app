//! Foreign functions used by the usage ledger (`dispatch-block-signal.ts`).

pub trait UsagePorts: Send + Sync {
    /// `daySpendSentence(block)`.
    fn day_spend_sentence(&self, day_block: &str) -> String;
    /// `process.kill(pid, 0)`: a frozen command that died frozen is never thawed.
    fn process_alive(&self, pid: i64) -> bool;
}

#[cfg(any(test, feature = "fake"))]
impl UsagePorts for crate::fake::Fake {
    fn day_spend_sentence(&self, day_block: &str) -> String {
        if !self.script("sentinel").is_null() {
            return format!("\u{a7}spend\u{a7}{day_block}");
        }
        day_block.to_string()
    }
    fn process_alive(&self, pid: i64) -> bool {
        !self.script("deadPids").as_array().is_some_and(|dead| dead.iter().any(|d| d.as_i64() == Some(pid)))
    }
}
