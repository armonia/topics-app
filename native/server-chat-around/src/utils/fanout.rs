//! Who receives a frame, and with which words. The sockets stay where they are:
//! each function answers the list of sends, in the order Bun makes them.

use std::collections::HashMap;

use serde_json::{json, Value};
use topics_server_core::js;

use crate::ports::FanoutPorts;

/// The data of one socket (`ws.data`), as far as the choice needs it.
#[derive(Debug, Clone, Default)]
pub struct Client {
    /// `readyState === 1`.
    pub open: bool,
    pub device_id: Option<String>,
    pub focused_topic_id: Option<String>,
    /// Everything else the grant and routing rules read.
    pub data: Value,
}

/// One frame for one socket.
#[derive(Debug, Clone, PartialEq)]
pub struct Delivery {
    /// The index of the client in the list given.
    pub client: usize,
    pub payload: String,
    /// The type, which decides the compression.
    pub frame_type: String,
}

/// The close code and reason of a revoked device.
pub const DEVICE_REVOKED: (u16, &str) = (4003, "device revoked");

fn frame_type(message: &Value) -> &str {
    message["type"].as_str().unwrap_or_default()
}

fn send(client: usize, message: &Value, payload: &str) -> Delivery {
    Delivery { client, payload: payload.to_owned(), frame_type: frame_type(message).to_owned() }
}

/// The open clients, but the excluded one.
fn open(clients: &[Client], exclude: Option<usize>) -> impl Iterator<Item = (usize, &Client)> {
    clients.iter().enumerate().filter(move |(i, c)| c.open && Some(*i) != exclude)
}

fn present(ports: &dyn FanoutPorts, mut message: Value) -> Value {
    let topic = &message["topic"];
    if topic["id"].is_string() {
        if let Some(presented) = ports.present_topic(topic) {
            message["topic"] = presented;
        }
    }
    message
}

/// `broadcast`.
pub fn broadcast(ports: &dyn FanoutPorts, clients: &[Client], message: Value, exclude: Option<usize>) -> Vec<Delivery> {
    let message = present(ports, message);
    let payload = js::stringify(&message);
    open(clients, exclude)
        .filter(|(_, c)| !(ports.is_guest(c) && !ports.may_receive_frame(c, &message)))
        .map(|(i, _)| send(i, &message, &payload))
        .collect()
}

/// `observeStreamAction`: what the feed of agent actions is told.
fn observe_stream(ports: &dyn FanoutPorts, message: &Value, topic_id: Option<&str>) {
    if !frame_type(message).starts_with("stream:") {
        return;
    }
    let session = message["sessionKey"].as_str();
    let id = topic_id
        .or_else(|| message["topicId"].as_str())
        .map(str::to_owned)
        .or_else(|| session.filter(|s| !s.is_empty()).and_then(|s| ports.topic_id_of_session(s)));
    let mut seen = serde_json::Map::new();
    seen.insert("type".into(), message["type"].clone());
    for name in ["late", "toolCall"] {
        if let Some(value) = message.get(name) {
            seen.insert(name.into(), value.clone());
        }
    }
    if let Some(id) = id {
        seen.insert("topicId".into(), Value::from(id));
    }
    if let Some(session) = session {
        seen.insert("sessionKey".into(), Value::from(session));
    }
    ports.observe_stream_action(Value::Object(seen));
}

/// The marks of a row without the names of the chats at its other end. One payload
/// goes to every guest: nobody's own shares are looked up, so no name goes out.
fn without_other_ends(mut blocks: Value) -> Value {
    let bare = |party: &Value| json!({ "kind": party["kind"], "id": null, "name": null });
    for block in blocks.as_array_mut().into_iter().flatten() {
        if let Some(cards) = block.get_mut("cards").and_then(Value::as_array_mut) {
            cards.iter_mut().for_each(|card| *card = bare(card));
        }
        if let Some(route) = block.get_mut("route").filter(|r| r.is_object()) {
            *route = json!({ "from": bare(&route["from"]), "to": bare(&route["to"]) });
        }
    }
    blocks
}

/// `broadcastToAll`: a topic frame reaches the windows holding the topic, a
/// guest only what it may see and never the picture sizes.
pub fn broadcast_to_all(ports: &dyn FanoutPorts, clients: &[Client], message: Value) -> Vec<Delivery> {
    let sized = match frame_type(&message) {
        "message:new" | "message:media" => ports.with_media_sizes(message.clone()),
        _ => message.clone(),
    };
    let presented = present(ports, sized);
    if frame_type(&message).starts_with("task:") {
        let card = &message["task"];
        if card["id"].is_string() && card["status"].is_string() {
            ports.observe_card_frame(card);
        }
    }
    ports.note_external_wait_frame(&message);
    let topic_id = ports
        .is_topic_frame(frame_type(&presented))
        .then(|| {
            presented["topicId"].as_str().map(str::to_owned).or_else(|| presented["sessionKey"].as_str().and_then(|s| ports.topic_id_of_session(s)))
        })
        .flatten()
        .filter(|id| !id.is_empty());
    let payload = js::stringify(&presented);
    let mut guest_payload: Option<String> = None;
    let mut out = Vec::new();
    for (i, client) in open(clients, None) {
        if topic_id.as_deref().is_some_and(|id| !ports.receives_topic_delta(client, id)) {
            continue;
        }
        let guest = ports.is_guest(client);
        if guest && !ports.may_receive_frame(client, &presented) {
            continue;
        }
        let words = if guest {
            guest_payload.get_or_insert_with(|| {
                let mut bare = presented.clone();
                let Some(frame) = bare.as_object_mut() else { return payload.clone() };
                let sizes = frame.shift_remove("mediaSizes");
                let blocks = frame.shift_remove("blocks");
                if sizes.is_none() && blocks.is_none() {
                    return payload.clone();
                }
                if let Some(blocks) = blocks {
                    frame.insert("blocks".into(), without_other_ends(blocks));
                }
                js::stringify(&bare)
            })
        } else {
            &payload
        };
        out.push(send(i, &presented, words));
    }
    observe_stream(ports, &message, None);
    out
}

/// `broadcastProject`: the row to who sees the project, a retraction to the others.
pub fn broadcast_project(ports: &dyn FanoutPorts, clients: &[Client], kind: &str, project: &Value) -> Vec<Delivery> {
    let mut observers: HashMap<&str, Value> = HashMap::new();
    let mut serialized: HashMap<String, String> = HashMap::new();
    let mut out = Vec::new();
    for (i, client) in open(clients, None) {
        let device = client.device_id.as_deref();
        let observer = observers.entry(device.unwrap_or_default()).or_insert_with(|| ports.observer_of_device(device));
        let message = ports.project_envelope(observer, kind, project);
        if ports.is_guest(client) && !ports.may_receive_frame(client, &message) {
            continue;
        }
        let payload = serialized.entry(frame_type(&message).to_owned()).or_insert_with(|| js::stringify(&message));
        out.push(send(i, &message, payload));
    }
    out
}

/// `broadcastToProjectViewers`: a frame about a project, to who sees it.
pub fn broadcast_to_project_viewers(ports: &dyn FanoutPorts, clients: &[Client], message: &Value, project: &Value) -> Vec<Delivery> {
    let mut sees: HashMap<&str, bool> = HashMap::new();
    let payload = js::stringify(message);
    let mut out = Vec::new();
    for (i, client) in open(clients, None) {
        if ports.is_guest(client) && !ports.may_receive_frame(client, message) {
            continue;
        }
        let device = client.device_id.as_deref();
        let visible = *sees
            .entry(device.unwrap_or_default())
            .or_insert_with(|| ports.sees_project(&ports.observer_of_device(device), project));
        if visible {
            out.push(send(i, message, &payload));
        }
    }
    out
}

/// `sendToDevice`: every socket of one device, no filter.
pub fn send_to_device(clients: &[Client], device_id: &str, message: &Value) -> Vec<Delivery> {
    let payload = js::stringify(message);
    open(clients, None).filter(|(_, c)| c.device_id.as_deref() == Some(device_id)).map(|(i, _)| send(i, message, &payload)).collect()
}

/// `closeDeviceSockets`: which sockets to close with [`DEVICE_REVOKED`].
pub fn device_sockets(clients: &[Client], device_id: &str) -> Vec<usize> {
    clients.iter().enumerate().filter(|(_, c)| c.device_id.as_deref() == Some(device_id)).map(|(i, _)| i).collect()
}

/// `broadcastToTopic`: the windows focused on the topic.
pub fn broadcast_to_topic(ports: &dyn FanoutPorts, clients: &[Client], topic_id: &str, message: &Value, exclude: Option<usize>) -> Vec<Delivery> {
    let payload = js::stringify(message);
    open(clients, exclude)
        .filter(|(_, c)| c.focused_topic_id.as_deref() == Some(topic_id))
        .filter(|(_, c)| !(ports.is_guest(c) && !ports.may_read_topic(c, topic_id)))
        .map(|(i, _)| send(i, message, &payload))
        .collect()
}

/// `broadcastToTopicSubscribers`: the windows with the topic open, and those
/// that declared nothing. Interest is asked first: it grants no access.
pub fn broadcast_to_topic_subscribers(ports: &dyn FanoutPorts, clients: &[Client], topic_id: &str, message: &Value, exclude: Option<usize>) -> Vec<Delivery> {
    let payload = js::stringify(message);
    let out = open(clients, exclude)
        .filter(|(_, c)| ports.receives_topic_delta(c, topic_id))
        .filter(|(_, c)| !(ports.is_guest(c) && !ports.may_read_topic(c, topic_id)))
        .map(|(i, _)| send(i, message, &payload))
        .collect();
    observe_stream(ports, message, Some(topic_id));
    out
}
