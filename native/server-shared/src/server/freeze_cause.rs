//! `shared/freeze-cause.ts`: which brake stopped a command, in the words its
//! agent reads when it goes on.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FreezeCause {
    /// Sustained swap: the freezer.
    Swap,
    /// Topics over its share of the processor: the governor.
    Cpu,
    /// The whole computer hot for a while: the ladder of remedies.
    Heat,
}

impl FreezeCause {
    pub fn why(self) -> &'static str {
        match self {
            FreezeCause::Swap => "con il Mac in swap", // allow-italian: text the model reads
            FreezeCause::Cpu => "perche' i suoi lavori usavano troppo processore", // allow-italian: same text
            FreezeCause::Heat => "perche' il computer era troppo carico", // allow-italian: same text
        }
    }
}
