//! `lib/attach-media-of-turn.ts`: attaches to the finished turn the media
//! files it named. A failure is reported, never swallowed in silence.

use serde_json::{json, Map, Value};

use crate::ports::TurnMedia;

pub fn attach_media_of_turn(session_key: &str, topic_id: Option<&str>, request_start_ms: i64, tools_of_turn: &[Value], row_id: &str, media: &dyn TurnMedia) {
    let attach = || -> Result<(), String> {
        let candidates = media.find_new_media_files(request_start_ms)?;
        let (own, others) = media.attribute(&candidates, tools_of_turn);
        if !others.is_empty() {
            let names: Vec<&str> = others.iter().map(|p| p.rsplit('/').next().unwrap_or(p)).collect();
            println!("[Media] {session_key}: {} files discarded, not named by this turn: {}", others.len(), names.join(", "));
        }
        if !own.is_empty() && !session_key.is_empty() {
            media.update_last_message_with_media(session_key, &own, row_id)?;
            let mut frame = Map::new();
            frame.insert("type".into(), json!("message:media"));
            frame.insert("sessionKey".into(), json!(session_key));
            frame.extend(topic_id.map(|t| ("topicId".to_string(), Value::from(t))));
            frame.insert("media".into(), json!(own));
            media.broadcast(Value::Object(frame))?;
        }
        Ok(())
    };
    if let Err(error) = attach() {
        eprintln!("[Media] {session_key}: attaching the media of the turn failed: {error}");
    }
}
