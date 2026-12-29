//! A person's message relayed by the channels service: its envelope, and what to quote of it.
//!
//! One text for the turn host and for the server, which compiles this file in its
//! own `user_words`. Both parents give it `head_units` and `trim`.

use std::sync::LazyLock;

use regex::Regex;

use super::{head_units, trim};

/// A turn of the channels service (`turn_context` and `turn_message` of `services/channels`): where it came from, who wrote, the tag's other attributes.
static CHANNEL_TURN: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(?:^|\n)\(turno [0-9]+ · ([^\n]*)\)\n\n<messaggio da="([^"\n]*)"([^>\n]*)>\n"#).ok() // allow-italian: the envelope the channels write
});
const CHANNEL_END: &str = "\n</messaggio>"; // allow-italian: the envelope the channels write
const CHANNEL_OWNER: &str = "proprietario=\"sì\""; // allow-italian: the envelope the channels write
/// How the errands open that the service writes under a person's name.
const CHANNEL_ERRANDS: [&str; 2] = ["Richiesta del gruppo «", "(lavoro finito: "]; // allow-italian: the envelope the channels write
const CHANNEL_JOB: &str = "lavoro programmato"; // allow-italian: the envelope the channels write
const CHANNEL_QUOTE: &str = "[In risposta a questo messaggio: «"; // allow-italian: the envelope the channels write
const ATTACHED_OPEN: &str = "<allegati>\n"; // allow-italian: the envelope the channels write
const ATTACHED_CLOSE: &str = "\n</allegati>"; // allow-italian: the envelope the channels write
const TRANSCRIPT: &str = "  trascrizione: "; // allow-italian: the envelope the channels write
/// What is kept of the message a channel reply quotes.
const QUOTED_MAX: usize = 200;

/// The parts of a message somebody wrote in a channel.
pub(super) struct ChannelMessage<'a> {
    before: &'a str,
    sender: &'a str,
    owner: bool,
    body: &'a str,
}

/// `None` for a job, an errand of the service, or any other text.
pub(super) fn channel_message(text: &str) -> Option<ChannelMessage<'_>> {
    let found = CHANNEL_TURN.as_ref()?.captures(text)?;
    let (envelope, place, sender, rest) = (found.get(0)?, found.get(1)?.as_str(), found.get(2)?.as_str(), found.get(3)?.as_str());
    let end = text.strip_suffix(CHANNEL_END)?.len();
    let body = trim(text.get(envelope.end()..end).unwrap_or_default());
    if place.starts_with(CHANNEL_JOB) || sender == "-" || CHANNEL_ERRANDS.iter().any(|p| body.starts_with(p)) {
        return None;
    }
    Some(ChannelMessage { before: text.get(..envelope.start())?, sender, owner: rest.contains(CHANNEL_OWNER), body })
}

/// What to quote of a message: a channel's envelope (recent chat, date, tag, the
/// quoted reply) takes more than a shortened message keeps, so their own words
/// come first and what goes with them after. Any other text stays as it is.
pub(super) fn said_in(text: &str) -> String {
    let Some(message) = channel_message(text) else { return text.to_string() };
    let mut said: Vec<&str> = Vec::new();
    let mut attached: Vec<&str> = Vec::new();
    let list = message.before.rsplit_once(ATTACHED_OPEN).and_then(|(_, list)| list.split_once(ATTACHED_CLOSE)).map(|(list, _)| list);
    let mut heard = false;
    for line in list.into_iter().flat_map(|l| l.split('\n')) {
        if let Some(file) = line.strip_prefix("- ") {
            attached.push(file);
            heard = false;
        } else if let Some(words) = line.strip_prefix(TRANSCRIPT) {
            // A voice note that was transcribed is its words, not a file.
            attached.pop();
            said.push(words);
            heard = true;
        } else if heard {
            said.push(line);
        }
    }
    let quote = message.body.strip_prefix(CHANNEL_QUOTE).and_then(|b| b.split_once("»]\n"));
    let (quoted, body) = match quote {
        Some((quoted, body)) => (format!(" [in reply to: {}]", head_units(quoted, QUOTED_MAX)), trim(body)),
        None => (String::new(), message.body),
    };
    if !body.is_empty() {
        said.push(body);
    }
    let name = message.sender.rsplit_once(" (").map_or(message.sender, |(name, _)| if name.is_empty() { message.sender } else { name });
    let who = if message.owner { String::new() } else { format!("{name}: ") };
    let files = if attached.is_empty() { String::new() } else { format!(" [attached: {}]", attached.join(", ")) };
    trim(&format!("{who}{}{quoted}{files}", said.join("\n"))).to_string()
}
