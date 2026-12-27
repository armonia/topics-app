//! `muse/args.ts`: the argv of `muse exec`.

#[derive(Debug, Clone, Default)]
pub struct ExecArgs<'a> {
    /// `None` or empty: the flag is not passed and the CLI reads its settings.
    pub model: Option<&'a str>,
    /// Always: a known id resumes, a fresh one starts.
    pub session_id: &'a str,
    pub reasoning_effort: Option<&'a str>,
    pub workspace: Option<&'a str>,
    pub approval_mode: Option<&'a str>,
    /// `muse exec` does not read the prompt from stdin.
    pub prompt_file: &'a str,
}

fn flag(args: &mut Vec<String>, name: &str, value: Option<&str>) {
    if let Some(value) = value.filter(|v| !v.is_empty()) {
        args.extend([name.to_string(), value.to_string()]);
    }
}

/// The argv of a chat turn, fresh or resumed.
pub fn build(opts: &ExecArgs) -> Vec<String> {
    let mut args: Vec<String> = ["exec", "--json", "--disable-reminders", "--user-input-auto-resolve", "--session-id", opts.session_id].map(String::from).to_vec();
    flag(&mut args, "--workspace", opts.workspace);
    flag(&mut args, "--model", opts.model);
    flag(&mut args, "--reasoning-effort", opts.reasoning_effort);
    if opts.approval_mode == Some("full-access") {
        args.extend(["--disable-approval", "--disable-sandbox"].map(String::from));
    }
    args.extend(["--prompt-file".to_string(), opts.prompt_file.to_string()]);
    args
}

/// The argv of a throwaway completion: no session is left in the log.
pub fn build_single_shot(model: Option<&str>, reasoning_effort: Option<&str>, prompt_file: &str) -> Vec<String> {
    let mut args: Vec<String> = ["exec", "--json", "--no-session-log"].map(String::from).to_vec();
    flag(&mut args, "--model", model);
    flag(&mut args, "--reasoning-effort", reasoning_effort);
    args.extend(["--prompt-file".to_string(), prompt_file.to_string()]);
    args
}
