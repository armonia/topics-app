//! `services/stale-threads.ts`: Discord threads the bot opened and left idle.
//! Read only: nothing here writes to Discord. Token and guild come from the caller.

use serde_json::{json, Value};

const DISCORD_EPOCH_MS: i64 = 1_420_070_400_000;
/// Clock and hourglass: the dots on a waiting thread.
const ACTIVE_DOTS: [&str; 2] = ["\u{1F552}", "\u{23F3}"];
pub const API: &str = "https://discord.com/api/v10";

fn id_of(value: &Value) -> String {
    crate::js::string(Some(value))
}

fn snowflake_ms(id: &str) -> Option<i64> {
    Some((id.parse::<u64>().ok()? >> 22) as i64 + DISCORD_EPOCH_MS)
}

/// `findStaleThreads`; `None` where Bun throws (an id that is not a number).
pub fn find(threads: &[Value], bot: &str, now_ms: i64, max_hours: f64) -> Option<Vec<Value>> {
    let mut out = Vec::new();
    for t in threads {
        if id_of(&t["owner_id"]) != bot {
            continue;
        }
        let name = t["name"].as_str().unwrap_or("");
        if ACTIVE_DOTS.iter().any(|d| crate::js::trim(name).starts_with(d)) {
            continue;
        }
        let meta = &t["thread_metadata"];
        if crate::js::truthy(meta.get("archived")) || crate::js::truthy(meta.get("locked")) {
            continue;
        }
        let last = t["last_message_id"].as_str().filter(|v| !v.is_empty()).or_else(|| t["id"].as_str())?;
        let idle = (now_ms - snowflake_ms(last)?) as f64 / 3_600_000.0;
        if idle > max_hours {
            out.push(json!({
                "id": t["id"], "name": t["name"], "parent": t["parent_id"],
                "idleHours": crate::js::value((idle * 10.0).round() / 10.0),
            }));
        }
    }
    Some(out)
}

async fn get(client: &reqwest::Client, base: &str, token: &str, path: &str) -> Result<Value, String> {
    let res = client.get(format!("{base}{path}")).header("Authorization", format!("Bot {token}")).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("discord {}", res.status().as_u16()));
    }
    res.json().await.map_err(|e| e.to_string())
}

/// `queryStaleThreads`.
pub async fn query(base: &str, token: &str, guild: &str, now_ms: i64, max_hours: f64) -> Result<Vec<Value>, String> {
    let client = crate::outbound_client::client_builder().timeout(std::time::Duration::from_secs(30)).build().map_err(|e| e.to_string())?;
    let me = get(&client, base, token, "/users/@me").await?;
    // The guild goes into the path: it may not leave its segment.
    if !guild.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("discord 404".into());
    }
    let active = get(&client, base, token, &format!("/guilds/{guild}/threads/active")).await?;
    let threads = active["threads"].as_array().ok_or("unexpected answer")?;
    find(threads, &id_of(&me["id"]), now_ms, max_hours).ok_or_else(|| "unexpected answer".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_bots_open_idle_threads_without_a_dot() {
        let old = "1";
        let threads = [
            json!({ "id": old, "owner_id": "me", "name": "a" }),
            json!({ "id": old, "owner_id": "other", "name": "b" }),
            json!({ "id": old, "owner_id": "me", "name": "\u{23F3} c" }),
            json!({ "id": old, "owner_id": "me", "thread_metadata": { "locked": true } }),
        ];
        let found = find(&threads, "me", DISCORD_EPOCH_MS + 30 * 3_600_000, 24.0).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0]["idleHours"], json!(30.0));
    }
}
