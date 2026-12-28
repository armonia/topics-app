//! Does a tool of this turn suspend the soft silence timer? (`server/lib/soft-timer-suspension.ts`)

/// With a provider that signals execution start only the started tools count;
/// otherwise the announcement is all it will ever say.
pub fn tools_suspend_soft_timer(announced: i64, executing: i64, provider_signals_exec_start: bool) -> bool {
    if provider_signals_exec_start {
        executing > 0
    } else {
        announced > 0
    }
}
