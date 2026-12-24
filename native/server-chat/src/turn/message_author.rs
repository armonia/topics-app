//! `lib/message-author.ts`: the author of a message, from who made the request.

use topics_server_core::rusqlite::{params, Connection, OptionalExtension};

use crate::ports::ActingPerson;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Author {
    pub author_person_id: Option<String>,
    pub author_device_id: Option<String>,
}

pub fn author_from_identity(db: &Connection, people: &dyn ActingPerson, device_id: Option<&str>) -> Author {
    Author {
        author_person_id: people.acting_person_id(db, device_id),
        author_device_id: device_id.map(str::to_string),
    }
}

/// The same author in words a person reads again later.
pub fn author_label(db: &Connection, people: &dyn ActingPerson, device_id: Option<&str>) -> String {
    let author = author_from_identity(db, people, device_id);
    if let Some(person) = author.author_person_id.filter(|p| !p.is_empty()) {
        let name: Option<Option<String>> = db
            .query_row("SELECT display_name FROM people WHERE id = ?1 AND revoked_at IS NULL", params![person], |r| r.get(0))
            .optional()
            .unwrap_or(None);
        if let Some(name) = name.flatten().filter(|n| !n.is_empty()) {
            return name;
        }
    }
    match author.author_device_id.filter(|d| !d.is_empty()) {
        Some(device) => {
            let units: Vec<u16> = device.encode_utf16().take(8).collect();
            format!("dispositivo {}", String::from_utf16_lossy(&units))
        }
        None => "questo computer".to_string(),
    }
}
