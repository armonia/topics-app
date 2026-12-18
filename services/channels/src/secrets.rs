//! Where a secret comes from, on any system: the same lookup for the config's `keychain:service/account` references.
//! Order: the environment, then a 0600 file under the secrets folder, then the macOS Keychain when the system has one.
//! A secret is never logged and never passed as an argument of a command.

use std::path::PathBuf;

/// `JC_SECRET_<SERVICE>_<ACCOUNT>` with every non-alphanumeric character turned into `_`, upper case.
pub fn env_name(service: &str, account: &str) -> String {
    let up = |s: &str| s.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_uppercase() } else { '_' }).collect::<String>();
    format!("JC_SECRET_{}_{}", up(service), up(account))
}

/// Names of the secret variables in this process environment. Children never inherit them: a guest's turn runs with
/// the service's environment otherwise, and on Linux there is no sandbox to hide it.
pub fn env_names() -> Vec<String> {
    std::env::vars_os().filter_map(|(k, _)| k.into_string().ok()).filter(|k| k.starts_with("JC_SECRET_")).collect()
}

/// The folder of the secret files: `JC_SECRETS_DIR`, else `secrets/` inside the data folder.
pub fn secrets_dir() -> PathBuf {
    resolve_secrets_dir(std::env::var("JC_SECRETS_DIR").ok())
}

/// `secrets_dir` with the variable passed in. Under test a `JC_SECRETS_DIR` outside the temp folder is refused:
/// an inherited variable would otherwise point a test at the real secret files.
pub(crate) fn resolve_secrets_dir(configured: Option<String>) -> PathBuf {
    match configured {
        Some(dir) => {
            let dir = PathBuf::from(dir);
            crate::prod_guard::check_secrets_path(&dir).unwrap_or_else(|error| panic!("{error}"));
            dir
        }
        None => crate::home_dir().join("secrets"),
    }
}

/// The value, trimmed, or `None` when no source has it.
pub fn lookup(service: &str, account: &str) -> Option<String> {
    let clean = |v: String| Some(v.trim().to_string()).filter(|v| !v.is_empty());
    if let Some(v) = std::env::var(env_name(service, account)).ok().and_then(clean) {
        return Some(v);
    }
    // a service may be nested (`acme/fic-token`, a Keychain service name with a slash), but no part may walk out
    // of the folder; the account is one plain name
    let safe = |p: &str| !p.is_empty() && p != "." && p != ".." && !p.contains('\\');
    if service.split('/').all(safe) && safe(account) && !account.contains('/') {
        if let Some(v) = std::fs::read_to_string(secrets_dir().join(service).join(account)).ok().and_then(clean) {
            return Some(v);
        }
    }
    keychain_unless_test(service, account, keychain)
}

/// The last source of `lookup`: never reached by a test, which would otherwise read the real Keychain.
pub(crate) fn keychain_unless_test(service: &str, account: &str, read: impl Fn(&str, &str) -> Option<String>) -> Option<String> {
    if crate::prod_guard::under_test() {
        return None;
    }
    read(service, account)
}

/// The secrets this machine hands to its command jobs: `job-secrets` in the data folder (written by `cutover.sh unpack`
/// from the `secret` lines of the main-node manifest), one `VARIABLE service/account` per line, `#` for comments.
/// Only references live there, never values: each one is resolved by `lookup` when a job starts, in the process that
/// starts it, so a value never reaches the run folder, the database, a log or an argument.
pub fn job_secret_refs() -> Vec<(String, String, String)> {
    let Ok(text) = std::fs::read_to_string(crate::home_dir().join("job-secrets")) else { return Vec::new() };
    parse_job_secrets(&text)
}

/// The lines of a `job-secrets` file that name a valid variable and a `service/account`; others are skipped.
pub fn parse_job_secrets(text: &str) -> Vec<(String, String, String)> {
    let var_ok = |v: &str| {
        v.starts_with(|c: char| c.is_ascii_uppercase())
            && v.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
            && !v.starts_with("JC_SECRET_")
            && !matches!(v, "PATH" | "HOME" | "USER" | "SHELL")
    };
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .filter_map(|l| {
            let mut w = l.split_whitespace();
            let (var, r) = (w.next()?, w.next()?);
            // the account is the last part: a Keychain service name may itself hold a slash
            let (svc, acc) = r.rsplit_once('/')?;
            (var_ok(var) && !svc.is_empty() && !acc.is_empty()).then(|| (var.to_string(), svc.to_string(), acc.to_string()))
        })
        .collect()
}

/// `(VARIABLE, value)` for every reference a source can answer; a missing secret is left out, and the job that needs
/// it says so and exits non-zero (it never falls back to the Keychain when the variable is there to be read).
pub fn resolve(refs: &[(String, String, String)]) -> Vec<(String, String)> {
    refs.iter().filter_map(|(var, svc, acc)| lookup(svc, acc).map(|v| (var.clone(), v))).collect()
}

#[cfg(target_os = "macos")]
fn keychain(service: &str, account: &str) -> Option<String> {
    let out = std::process::Command::new("/usr/bin/security").args(["find-generic-password", "-s", service, "-a", account, "-w"]).output().ok()?;
    let v = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (out.status.success() && !v.is_empty()).then_some(v)
}

#[cfg(not(target_os = "macos"))]
fn keychain(_service: &str, _account: &str) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_then_file_and_no_path_escape() {
        let d = std::env::temp_dir().join(format!("jc-secrets-{}", std::process::id()));
        std::fs::create_dir_all(d.join("svc")).unwrap();
        std::fs::write(d.join("svc").join("acc"), "from-file\n").unwrap();
        // SAFETY: the variables are private to this test and no other test reads them
        unsafe {
            std::env::set_var("JC_SECRETS_DIR", &d);
        }
        assert_eq!(lookup("svc", "acc").as_deref(), Some("from-file"));
        assert_eq!(env_name("a-b", "c.d"), "JC_SECRET_A_B_C_D");
        unsafe {
            std::env::set_var("JC_SECRET_SVC_ACC", " from-env ");
        }
        assert_eq!(lookup("svc", "acc").as_deref(), Some("from-env"));
        assert!(lookup("../svc", "acc").is_none() || cfg!(target_os = "macos"));
        std::fs::create_dir_all(d.join("a/b")).unwrap();
        std::fs::write(d.join("a/b/acc"), "nested\n").unwrap();
        assert_eq!(lookup("a/b", "acc").as_deref(), Some("nested"), "a service name with a slash is a nested folder");
        assert!(lookup("a/../a/b", "acc").is_none() || cfg!(target_os = "macos"), "no part may walk out");
        // the FIC line of docs/principale-manifest.txt, from job-secrets to the variable a job gets
        std::fs::create_dir_all(d.join("acme/fic-token-jarvis")).unwrap();
        std::fs::write(d.join("acme/fic-token-jarvis/acme"), "fic-from-file\n").unwrap();
        let refs = parse_job_secrets("FIC_TOKEN acme/fic-token-jarvis/acme\n");
        assert_eq!(resolve(&refs), [("FIC_TOKEN".to_string(), "fic-from-file".to_string())]);
        assert!(lookup("a//b", "acc").is_none() || cfg!(target_os = "macos"), "an empty part is refused");
        unsafe {
            std::env::remove_var("JC_SECRET_SVC_ACC");
            std::env::remove_var("JC_SECRETS_DIR");
        }
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn job_secret_lines_keep_only_valid_references() {
        let refs = parse_job_secrets("# c\nTOPICS_TOKEN topics/agent-token\nbad-name x/y\nPATH a/b\nJC_SECRET_X a/b\nNO_SLASH abc\nFIC_TOKEN acme/fic/acc\n");
        let vars: Vec<&str> = refs.iter().map(|r| r.0.as_str()).collect();
        assert_eq!(vars, ["TOPICS_TOKEN", "FIC_TOKEN"]);
        assert_eq!(refs[0], ("TOPICS_TOKEN".into(), "topics".into(), "agent-token".into()));
        assert_eq!(refs[1], ("FIC_TOKEN".into(), "acme/fic".into(), "acc".into()), "the account is the last part");
    }
}
