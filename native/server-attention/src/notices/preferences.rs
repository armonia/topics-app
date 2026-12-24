//! The reading side of `server/notices/preferences.ts`. A missing row, or a row
//! that cannot be read, is the default.

use serde_json::json;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_metering::schedule::deliver::settings::parse_delivery_settings;
use topics_server_shared::server::orgs::acting_person_id;

use super::routing::{NoticePreference, NoticeSound, SoundPreference, NOTICE_SOUND_IDS};
use super::NoticeType;

/// The key of an installation that has no owner row yet.
const NO_PERSON: &str = "owner";

/// Whose preferences a device follows (`noticePersonOf` with no role: the guest
/// key is for the routes, and a guest gets no frame of its own).
pub fn notice_person_of(db: &Connection, device_id: Option<&str>) -> String {
    if let Some(device) = device_id.filter(|d| !d.is_empty()) {
        // A read that fails must not take the notice with it: it follows the owner's choices.
        let person = db.query_row("SELECT person_id FROM devices WHERE id = ?", [device], |r| r.get::<_, Option<String>>(0)).optional();
        if let Some(person) = person.ok().flatten().flatten().filter(|p| !p.is_empty()) {
            return person;
        }
    }
    acting_person_id(db, None).unwrap_or_else(|| NO_PERSON.into())
}

/// `quietHours` of the columns, checked by the parser of the delivery settings.
fn quiet_hours(from: Option<String>, to: Option<String>, tz: Option<String>) -> Option<topics_server_metering::schedule::deliver::settings::QuietHours> {
    let raw = json!({ "quietHours": { "from": from, "to": to, "tz": tz } }).to_string();
    parse_delivery_settings(Some(&raw), None).quiet_hours
}

pub fn read_notice_preference(db: &Connection, person_id: &str, kind: NoticeType) -> NoticePreference {
    let row = db
        .query_row(
            "SELECT mac, phone, sound, sound_id, sound_volume, sound_repeat, quiet_from, quiet_to, quiet_tz FROM notice_preferences WHERE person_id = ? AND type = ?",
            [person_id, kind.as_str()],
            |r| {
                let id: String = r.get(3)?;
                // A sound a later release added and this one does not know.
                let id = if NOTICE_SOUND_IDS.contains(&id.as_str()) { id } else { NOTICE_SOUND_IDS[0].to_string() };
                Ok(NoticePreference {
                    mac: r.get::<_, i64>(0)? != 0,
                    phone: r.get::<_, i64>(1)? != 0,
                    sound: SoundPreference {
                        on: r.get::<_, i64>(2)? != 0,
                        sound: NoticeSound { id, volume: r.get(4)?, repeat: r.get(5)? },
                        quiet_hours: quiet_hours(r.get(6)?, r.get(7)?, r.get(8)?),
                    },
                })
            },
        )
        .optional()
        .unwrap_or_else(|err| {
            eprintln!("[notices] preferences unreadable, defaults used: {err}");
            None
        });
    row.unwrap_or_default()
}
