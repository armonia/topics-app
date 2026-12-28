//! `server/lib/agent-env.ts`: the environment an agent's commands run in.

use std::path::Path;

use serde_json::{Map, Value};

use super::expand_home::home_dir_in;
use super::{node_join, Env};

const ENV_ALLOWLIST: &[&str] = &[
    "PATH", "HOME", "TERM", "LANG", "LC_ALL", "LC_CTYPE",
    "NODE_ENV", "TZ", "USER", "SHELL", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
    "ANTHROPIC_API_KEY",
    "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
    "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT",
    "TEMP", "TMP", "ProgramData", "ProgramFiles", "ProgramFiles(x86)",
    "ProgramW6432", "CommonProgramFiles", "USERNAME", "USERDOMAIN",
    "COMPUTERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
];

const ENV_DENY_PATTERNS: [&str; 7] = ["API_KEY", "TOKEN", "SECRET", "PASSWORD", "PRIVATE_KEY", "CREDENTIAL", "AUTH"];

/// The allowlisted variables of `source` that pass the blocklist.
pub fn agent_base_env(source: &Env) -> Map<String, Value> {
    let mut env = Map::new();
    for key in ENV_ALLOWLIST.iter().copied() {
        let Some(value) = source(key).filter(|v| !v.is_empty()) else { continue };
        let upper = key.to_ascii_uppercase();
        if key != "ANTHROPIC_API_KEY" && ENV_DENY_PATTERNS.iter().any(|p| upper.contains(p)) {
            continue;
        }
        env.insert(key.into(), value.into());
    }
    if source("PW_OFFLOAD").as_deref() != Some("off") {
        let preload = pw_preload_path(source);
        if Path::new(&preload).exists() {
            env.insert("NODE_OPTIONS".into(), format!("--require={preload}").into());
        }
    }
    env
}

/// The one place that says where the browser preload lives.
pub fn pw_preload_path(source: &Env) -> String {
    let home = source("HOME").unwrap_or_else(|| home_dir_in(&super::process_env));
    node_join(&[&home, ".claude/setup/shared/pw-offload/preload.cjs"])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |k: &str| map.get(k).cloned()
    }

    #[test]
    fn secrets_stay_out_and_the_cli_key_stays_in() {
        let out = agent_base_env(&env(&[("PATH", "/bin"), ("TOPICS_LICENSE_TOKEN", "x"), ("ANTHROPIC_API_KEY", "k"), ("OPENAI_API_KEY", "o"), ("LANG", ""), ("HOME", "/nowhere")]));
        assert_eq!(out.keys().collect::<Vec<_>>(), ["PATH", "HOME", "ANTHROPIC_API_KEY"]);
    }

    #[test]
    fn preload_only_when_the_file_is_there_and_not_off() {
        let dir = std::env::temp_dir().join(format!("agents-around-env-{}", std::process::id()));
        let shared = dir.join(".claude/setup/shared/pw-offload");
        std::fs::create_dir_all(&shared).unwrap();
        std::fs::write(shared.join("preload.cjs"), "").unwrap();
        let home = dir.to_str().unwrap();
        assert!(agent_base_env(&env(&[("HOME", home)])).contains_key("NODE_OPTIONS"));
        assert!(!agent_base_env(&env(&[("HOME", home), ("PW_OFFLOAD", "off")])).contains_key("NODE_OPTIONS"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn an_agent_child_keeps_the_cache_folder() {
        let source = |name: &str| (name == "XDG_CACHE_HOME").then(|| "/c".to_string());
        assert_eq!(agent_base_env(&source)["XDG_CACHE_HOME"], "/c");
    }
}
