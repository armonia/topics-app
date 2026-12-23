//! `/api/pc`: the home PC as `pc-state` sees it (asleep, on, working), with the Mac's load. The tool is the user's own
//! (`<home>/bin/pc-state`), it never wakes the PC. The day-long history of the PC is written by the scheduled round of
//! the channels service, not here: this read only keeps a copy for 50 s, like the Node hub did.
use serde_json::{Value, json};
use std::path::Path;

/// The answer of `pc-state`, or the «unknown» state with the reason when the tool does not answer in 10 s.
pub async fn read(bin: &Path) -> Value {
    let Some(b) = bin.to_str() else { return unknown("percorso illeggibile") };
    match super::run(b, &[], 10).await {
        Some((_, text)) => serde_json::from_str::<Value>(text.trim()).unwrap_or_else(|_| unknown("risposta illeggibile")),
        None => unknown("pc-state non risponde"),
    }
}

fn unknown(why: &str) -> Value {
    json!({ "pc": "sconosciuto", "perche": why, "avviso": false })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_missing_tool_is_unknown_not_an_error() {
        let v = read(Path::new("/nonexistent/pc-state")).await;
        assert_eq!(v["pc"], "sconosciuto");
        assert_eq!(v["avviso"], false);
        assert!(v["perche"].as_str().unwrap().len() > 3);
    }

    #[tokio::test]
    async fn the_tools_json_goes_through_untouched() {
        let dir = std::env::temp_dir().join(format!("reads-pc-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tool = dir.join("pc-state");
        std::fs::write(&tool, "#!/bin/sh\nprintf '{\"pc\":\"lavora\",\"perche\":\"ssh attivo (2 sessioni)\",\"mac\":2.38,\"soglia\":1.5,\"avviso\":false}'\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let v = read(&tool).await;
        assert_eq!(v, json!({ "pc": "lavora", "perche": "ssh attivo (2 sessioni)", "mac": 2.38, "soglia": 1.5, "avviso": false }));
        std::fs::write(&tool, "#!/bin/sh\necho non-json\n").unwrap();
        assert_eq!(read(&tool).await["perche"], "risposta illeggibile");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
