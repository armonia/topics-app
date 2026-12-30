//! `GET /api/agent-channels/column` and `/conversation`: the channels under the
//! projects, and both sides of one (`server/routes/agent-channels.ts`).

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Instant;

use axum::response::Response;
use regex::Regex;
use serde_json::{json, Value};
use topics_server_core::Reply;

use crate::links::Link;
use crate::{channels, feed, health, js, registry, remembered, Cached, Routes, CACHE};

/// Where the words begin, past the marks the service puts before them.
static WORDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]").expect("a pattern of this file"));

impl Routes {
    /// The names of the last minute. `drawn`: the channels about to be shown.
    /// One with no name in hand is read again as soon as the service's file has
    /// moved: linked a moment ago, it would say «unnamed» for the rest of the minute.
    pub(crate) fn titles_now(&self, drawn: &[&str]) -> Option<Value> {
        let mut kept = self.titles.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let signature = || feed::signature(&self.env.channels_db);
        if let Some((read_under, cached)) = kept.as_ref().filter(|(_, cached)| cached.at.elapsed() <= CACHE) {
            let named = |chat: &&str| cached.value.get(*chat).and_then(Value::as_str).is_some_and(|name| !name.is_empty());
            if drawn.iter().all(named) || signature() == *read_under {
                return Some(cached.value.clone());
            }
        }
        let read_under = signature();
        let value = self.read_db(json!({}), channels::titles)?;
        *kept = Some((read_under, Cached { at: Instant::now(), value: value.clone() }));
        Some(value)
    }

    pub(crate) fn places_now(&self) -> Option<Value> {
        remembered(&self.places, || self.read_db(json!({}), channels::places))
    }

    /// What the channel service says of itself, asked at most once a minute for
    /// the whole server (`services/channel-health.ts`). Null: not installed here.
    pub(crate) fn health_now(&self) -> Value {
        if !self.env.channels_home.join("config.json").exists() {
            return Value::Null;
        }
        let ask = || {
            let health = health::check();
            Some(health.json())
        };
        remembered(&self.health, ask).unwrap_or(Value::Null)
    }

    /// What the service says is wrong; `None` when it is well or not installed.
    pub(crate) fn trouble(&self) -> Option<String> {
        let health = self.health_now();
        (health["ok"] == false).then(|| health["text"].as_str().unwrap_or("").to_string())
    }

    fn facts_now(&self, chats: &[&str]) -> Option<HashMap<String, feed::Facts>> {
        let mut kept = self.facts.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let signature = feed::signature(&self.env.channels_db);
        let key = format!("{signature}|{}", chats.join(","));
        if let Some((_, facts)) = kept.as_ref().filter(|(known, _)| !signature.is_empty() && *known == key) {
            return facts.clone();
        }
        let facts = feed::facts(&self.env.channels_db, chats);
        *kept = Some((key, facts.clone()));
        facts
    }

    /// The channels under the projects the asker sees. A channel the service
    /// says nothing of keeps its row: it is down, not gone.
    pub(crate) fn column(&self, links: &[Link]) -> Option<Value> {
        let mine: Vec<&Link> = links.iter().filter(|link| link.seen).collect();
        if mine.is_empty() {
            return Some(json!({ "rows": [] }));
        }
        let chats: Vec<&str> = mine.iter().map(|link| link.chat.as_str()).collect();
        let facts = self.facts_now(&chats);
        let health = self.health_now();
        let trouble = (health["ok"] == false).then(|| health["text"].as_str().unwrap_or(""));
        // Of an answer only the dropped links count; no answer is judged whole.
        let said = trouble.map(|text| health["lost"].as_str().unwrap_or(text)).filter(|words| !words.is_empty());
        let titles = self.titles_now(&chats)?;
        let row = |link: &&Link| {
            let fact = facts.as_ref().and_then(|facts| facts.get(&link.chat));
            let service = fact.map_or("", |f| f.service.as_str());
            let down = facts.is_none() || feed::is_down(service, said);
            let why = said.or(trouble).filter(|_| down).map(|words| WORDS.find(words).map_or("", |m| &words[m.start()..]));
            let arrivals: Vec<Value> = fact.into_iter().flat_map(|f| f.arrivals.iter().copied().map(js::value)).collect();
            json!({
                "projectPath": link.project_path,
                "chat": link.chat,
                "service": service,
                "name": titles.get(&link.chat),
                "last": js::value(fact.map_or(0.0, |f| f.last)),
                "state": fact.and_then(|f| f.state).filter(|_| !down),
                "arrivals": arrivals,
                "down": down,
                "why": why,
            })
        };
        Some(json!({ "rows": mine.iter().map(row).collect::<Vec<_>>() }))
    }

    /// Both sides of one channel. One that sits only under projects the asker
    /// cannot see does not exist for them.
    pub(crate) fn conversation(&self, links: &[Link], chat: &str) -> Option<Response> {
        let mut of_chat = links.iter().filter(|link| link.chat == chat).peekable();
        if of_chat.peek().is_some() && !of_chat.any(|link| link.seen) {
            return Some(Reply::json_status(404, json!({ "error": "unknown channel" })));
        }
        let Some(mut talk) = feed::conversation(&self.env.channels_db, chat) else {
            return Some(Reply::json_status(503, json!({ "error": "the channel service's data cannot be read" })));
        };
        let places = self.places_now()?;
        if let Some(id) = talk["answering"].as_str().filter(|id| !id.is_empty()).map(str::to_string) {
            talk["answering"] = Value::from(registry::name_of(&self.env, &id)?);
        }
        for line in talk["lines"].as_array_mut().into_iter().flatten().filter(|line| !line["thread"].is_null()) {
            let place = places.get(format!("{chat}:{}", js::string(line.get("thread"))));
            if let Some(name) = place.and_then(|place| place.get("thread")).filter(|name| !name.is_null()) {
                line["thread"] = name.clone();
            }
        }
        Some(Reply::json(talk))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Env;

    fn link(path: &str, chat: &str, seen: bool) -> Link {
        Link { project_path: path.into(), chat: chat.into(), seen }
    }

    /// Nothing of the channel service is on this machine.
    fn nowhere() -> Routes {
        let none = std::path::PathBuf::from("/nowhere");
        Routes::new(Env { channels_home: none.clone(), channels_db: none.join("c.sqlite"), ..Env::from_process(none) })
    }

    #[test]
    fn only_the_channels_the_asker_sees_and_none_is_not_a_question_to_the_service() {
        let routes = nowhere();
        assert_eq!(routes.column(&[link("/w/hidden", "7", false)]), Some(json!({ "rows": [] })));
        assert!(routes.health.lock().unwrap().is_none());
        let column = routes.column(&[link("/w/hidden", "7", false), link("/w/site", "9", true)]).unwrap();
        let row = json!({ "projectPath": "/w/site", "chat": "9", "service": "", "name": null, "last": 0.0, "state": null, "arrivals": [], "down": true, "why": null });
        assert_eq!(column, json!({ "rows": [row] }), "the file is gone: the row stays and says so");
    }

    #[test]
    fn only_a_dropped_link_or_no_answer_takes_the_line_down() {
        let home = std::env::temp_dir().join(format!("channel-health-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("config.json"), "{}").unwrap();
        let path = home.join("c.sqlite");
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(
                r#"CREATE TABLE turns (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, text TEXT, status TEXT, created INTEGER, meta TEXT);
                   INSERT INTO turns VALUES (1, 'discord', '7', '', 'a', 'done', 5000, '{}');
                   INSERT INTO turns VALUES (2, 'whatsapp', '8', '', 'b', 'done', 5000, '{}');"#,
            )
            .unwrap();
        let routes = Routes::new(Env { channels_home: home.clone(), channels_db: path, ..Env::from_process(home.clone()) });
        let down = |code: i32, out: &str| {
            let value = health::read(code, out.to_string()).json();
            *routes.health.lock().unwrap() = Some(Cached { at: Instant::now(), value });
            let column = routes.column(&[link("/w/site", "7", true), link("/w/site", "8", true)]).unwrap();
            [column["rows"][0]["down"] == true, column["rows"][1]["down"] == true]
        };
        assert_eq!(down(1, "\u{26a0}\u{fe0f} Canali: 1 lavori senza esito"), [false, false]);
        assert_eq!(down(1, "\u{26a0}\u{fe0f} Canali: WhatsApp scollegato; 2 messaggi non consegnati su discord nell'ultima ora"), [false, true]);
        assert_eq!(down(127, ""), [true, true]);
        assert_eq!(down(1, ""), [true, true]);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_channel_nobody_had_written_in_has_its_name_at_the_next_reading() {
        let home = std::env::temp_dir().join(format!("channel-names-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let path = home.join("c.sqlite");
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            r##"CREATE TABLE turns (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, text TEXT, status TEXT, created INTEGER, meta TEXT);
                INSERT INTO turns VALUES (1, 'discord', '7', '', 'ciao', 'done', 5000, '{"chat_title":"#lancio"}');"##,
        )
        .unwrap();
        let routes = Routes::new(Env { channels_home: home.clone(), channels_db: path, ..Env::from_process(home.clone()) });
        let names = || {
            let column = routes.column(&[link("/w/site", "7", true), link("/w/site", "9", true)]).unwrap();
            [column["rows"][0]["name"].clone(), column["rows"][1]["name"].clone()]
        };
        assert_eq!(names(), [json!("#lancio"), Value::Null]);
        db.execute_batch(r##"INSERT INTO turns VALUES (2, 'discord', '9', '', 'eccoci', 'done', 6000, '{"chat_title":"#clienti"}');"##).unwrap();
        assert_eq!(names(), [json!("#lancio"), json!("#clienti")]);
        // Windows removes no file that is still open.
        drop(db);
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_channel_under_hidden_projects_does_not_exist_and_a_file_that_cannot_be_read_is_an_error() {
        let routes = nowhere();
        let status = |links: &[Link]| routes.conversation(links, "7").unwrap().status().as_u16();
        assert_eq!(status(&[link("/w/hidden", "7", false)]), 404);
        assert_eq!(status(&[link("/w/hidden", "7", false), link("/w/site", "7", true)]), 503);
        assert_eq!(status(&[link("/w/hidden", "9", false)]), 503, "under no project: it is nobody's secret");
    }
}
