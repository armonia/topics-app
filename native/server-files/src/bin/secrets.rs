//! What `parity-secrets.test.ts` asks: one JSON request per line on stdin, one
//! boolean per line on stdout. It listens on nothing.

use std::io::BufRead;
use std::path::Path;

use serde_json::Value;
use topics_server_files::home::secret::{bytes_hold_secret, is_secret_file};

fn main() {
    for line in std::io::stdin().lock().lines() {
        let Some(asked) = line.ok().and_then(|l| serde_json::from_str::<Value>(&l).ok()) else { break };
        let text = |key: &str| asked[key].as_str().unwrap_or_default().to_owned();
        let holds = match asked["path"].as_str() {
            Some(path) => is_secret_file(Path::new(&text("home")), Path::new(path)),
            None => {
                let bytes: Vec<u8> = asked["bytes"].as_array().into_iter().flatten().filter_map(|b| b.as_u64().and_then(|b| u8::try_from(b).ok())).collect();
                bytes_hold_secret(&bytes, asked["code"] == true)
            }
        };
        println!("{holds}");
    }
}
