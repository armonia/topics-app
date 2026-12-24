//! How the tools still hanging are closed when the turn ends
//! (`server/lib/tool-finalize-status.ts`).

use crate::ports::AbortCauses;
use crate::tool_output_store::text::js_trim;

/// The text a failed tool result carries: a failure always says something.
pub fn failed_tool_text(result: &str, tool_name: Option<&str>) -> String {
    if !js_trim(result).is_empty() {
        return result.to_string();
    }
    format!(
        "{} reported a failure with no message; the call may or may not have run, check its effect before retrying",
        tool_name.unwrap_or("tool")
    )
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolOutcome {
    /// `success` or `error`.
    pub status: &'static str,
    /// Present only on the error: the sentence the user reads on the tool.
    pub error: Option<String>,
}

/// `reason` is how the stream ended (`done`, `error`, `aborted`); `end` and
/// `cause` are what the provider says (`TurnEndInfo`).
pub fn tool_outcome_at_turn_end(
    causes: &dyn AbortCauses,
    reason: &str,
    end: Option<&str>,
    cause: Option<&str>,
    error_msg: Option<&str>,
) -> ToolOutcome {
    let failed = |error: String| ToolOutcome { status: "error", error: Some(error) };
    if reason == "aborted" {
        let machine = cause.and_then(|cause| causes.machine_stop_tool_error(cause));
        return failed(machine.unwrap_or_else(|| "Aborted by user".into()));
    }
    if reason == "error" {
        return failed(error_msg.filter(|m| !m.is_empty()).unwrap_or("Stream ended with error").to_string());
    }
    if end == Some("max_tokens") {
        return failed("Chiamata tagliata: il turno ha raggiunto il limite di lunghezza mentre scriveva gli argomenti".into());
    }
    ToolOutcome { status: "success", error: None }
}
