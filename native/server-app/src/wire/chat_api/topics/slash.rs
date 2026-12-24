//! What the "/" menu reads of the disk and of the engines
//! (`server/lib/slash-command-source.ts`, `native-parity.ts`).

use std::collections::HashSet;

use serde_json::Value;
use topics_server_chat_around::ports::{CommandFile, EngineList, SlashHost};
use topics_server_chat_around::slash_command_menu::{slash_menu_entries, SlashMenuQuery};
use topics_server_shared::server::{native_parity, slash_command_source as source};

struct Sources;

impl SlashHost for Sources {
    fn command_files(&self, home: &str, cwd: &str) -> Vec<CommandFile> {
        source::list_slash_command_files(home, cwd)
            .into_iter()
            .filter_map(|f| Some(CommandFile { name: f.name, file: f.file, kind: serde_json::to_value(f.kind).ok()?.as_str()?.to_string() }))
            .collect()
    }

    fn disabled_skills(&self, home: &str, cwd: &str) -> HashSet<String> {
        source::disabled_skill_names(home, cwd).into_iter().collect()
    }

    fn engine_commands(&self, session_key: Option<&str>, provider: &str, project_path: Option<&str>) -> Option<EngineList> {
        let found = source::engine_commands_for(session_key, provider, project_path)?;
        let commands = found.commands.iter().filter_map(|c| serde_json::to_value(c).ok()).collect();
        Some(EngineList { commands, from: found.from.to_string() })
    }

    fn native_skills(&self, home: &str, cwd: &str) -> Vec<(String, String)> {
        native_parity::list_skills(home, cwd).into_iter().map(|s| (s.name, s.description)).collect()
    }
}

pub(super) fn entries(provider: Option<&str>, session_key: Option<&str>, project_path: Option<&str>, cwd: &str, home: String) -> Value {
    let query = SlashMenuQuery {
        provider: provider.map(str::to_string),
        session_key: session_key.map(str::to_string),
        project_path: project_path.map(str::to_string),
        cwd: cwd.to_string(),
        home,
    };
    Value::Array(slash_menu_entries(&query, &Sources))
}
