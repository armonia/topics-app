//! #5725: a PowerShell line is read by the fixed refusals as the bash it amounts
//! to. `parity-review.test.ts` compares the rewrite with Bun's.
#![cfg(unix)]

use serde_json::json;
use topics_server_native_agent::guard::review::*;

fn request(command: &str) -> ReviewRequest {
    ReviewRequest { tool_name: "PowerShell".into(), input: json!({ "command": command }), cwd: Some("/srv/work/project".into()), ..ReviewRequest::default() }
}

#[test]
fn a_powershell_line_that_destroys_is_refused() {
    for command in ["Remove-Item -Recurse -Force ~", "Get-ChildItem . | Remove-Item -Recurse -Force", "iex 'Remove-Item -Recurse -Force /'", "if ($true) { rm -r -fo $env:USERPROFILE }"] {
        assert!(fixed_refusal(&request(command), Chat { free: false, reviewed: true }).is_some(), "passed: {command}");
    }
}

#[test]
fn a_harmless_powershell_line_is_left_to_the_model_and_never_to_the_list_of_reads() {
    for command in ["Get-ChildItem -Force", "git status"] {
        assert_eq!(fixed_refusal(&request(command), Chat { free: false, reviewed: true }), None, "{command}");
        assert_eq!(fixed_verdict(&request(command)), None, "{command}");
    }
    assert!(is_shell_tool("PowerShell"));
}
