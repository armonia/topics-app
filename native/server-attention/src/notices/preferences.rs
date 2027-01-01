//! `server/notices/preferences.ts`. A missing row, or one that cannot be read,
//! is the default: the error goes towards the notice too many, never the one lost.

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};
use topics_server_metering::schedule::deliver::settings::{parse_delivery_settings, QuietHours};

use super::routing::{NoticePreference, SoundPreference};
use super::types::{notice_sound_id_of, NoticeSound, NoticeType, DECIDE_AGAIN_MINUTES, NOTICE_REPEAT_MAX, NOTICE_SOUND_IDS, OWN_SOUND_ID};

/// The key of an installation that has no owner row yet.
const NO_PERSON: &str = "owner";

/// Whose preferences a device follows. A guest device with no person gets a key
/// of its own: the fallback would answer with the owner of the machine.
pub fn notice_person_of(db: &Connection, device_id: Option<&str>, guest: bool) -> String {
    let text = |sql: &str, bound: &[&str]| {
        db.query_row(sql, topics_server_core::rusqlite::params_from_iter(bound), |r| r.get::<_, Option<String>>(0))
            .optional()
            .ok()
            .flatten()
            .flatten()
            .filter(|p| !p.is_empty())
    };
    if let Some(device) = device_id.filter(|d| !d.is_empty()) {
        if let Some(person) = text("SELECT person_id FROM devices WHERE id = ?", &[device]) {
            return person;
        }
        if guest {
            return format!("device:{device}");
        }
    }
    text("SELECT person_id FROM installation_owners ORDER BY is_default DESC LIMIT 1", &[]).unwrap_or_else(|| NO_PERSON.into())
}

/// `parseQuietHours`, as the scheduled deliveries read it.
fn quiet_hours_of(value: &Value) -> Option<QuietHours> {
    parse_delivery_settings(Some(&json!({ "quietHours": value }).to_string()), None).quiet_hours
}

pub fn read_notice_preference(db: &Connection, person_id: &str, notice: NoticeType) -> NoticePreference {
    let read = db
        .query_row(
            "SELECT mac, phone, sound, sound_id, sound_volume, sound_repeat, quiet_from, quiet_to, quiet_tz, sound_again_min FROM notice_preferences WHERE person_id = ? AND type = ?",
            params![person_id, notice.as_str()],
            |r| {
                let id: String = r.get(3)?;
                Ok(NoticePreference {
                    mac: r.get::<_, i64>(0)? != 0,
                    phone: r.get::<_, i64>(1)? != 0,
                    sound: SoundPreference {
                        on: r.get::<_, i64>(2)? != 0,
                        sound: NoticeSound {
                            // A sound a later release added and this one does not know.
                            id: notice_sound_id_of(&id).map_or_else(|| NoticeSound::default().id, String::from),
                            volume: r.get(4)?,
                            repeat: r.get(5)?,
                        },
                        quiet_hours: quiet_hours_of(&json!({ "from": r.get::<_, Option<String>>(6)?, "to": r.get::<_, Option<String>>(7)?, "tz": r.get::<_, Option<String>>(8)? })),
                        again_min: r.get::<_, Option<i64>>(9)?.filter(|m| DECIDE_AGAIN_MINUTES.contains(m)),
                    },
                })
            },
        )
        .optional();
    match read {
        Ok(found) => found.unwrap_or_default(),
        Err(why) => {
            eprintln!("[notices] preferences unreadable, defaults used: {why}");
            NoticePreference::default()
        }
    }
}

/// The preference as the routes show it (`{mac, phone, sound: {...}}`).
pub fn preference_json(p: &NoticePreference) -> Map<String, Value> {
    let quiet = p.sound.quiet_hours.as_ref().map(|q| {
        let mut out = json!({ "from": q.from, "to": q.to });
        if let Some(tz) = &q.tz {
            out["tz"] = tz.as_str().into();
        }
        out
    });
    let mut out = Map::new();
    out.insert("mac".into(), p.mac.into());
    out.insert("phone".into(), p.phone.into());
    out.insert(
        "sound".into(),
        json!({ "id": p.sound.sound.id, "volume": p.sound.sound.volume, "repeat": p.sound.sound.repeat, "on": p.sound.on, "quietHours": quiet, "againMin": p.sound.again_min }),
    );
    out
}

/// A whole number in range, `1.0` included.
fn whole_in(value: &Value, min: i64, max: i64) -> Option<i64> {
    let n = value.as_f64().filter(|n| n.fract() == 0.0)?;
    (n >= min as f64 && n <= max as f64).then_some(n as i64)
}

/// `current` with the fields of `patch` on top, or why it is refused. Unknown fields are refused too.
pub fn patch_notice_preference(current: &NoticePreference, patch: &Value, notice: NoticeType) -> Result<NoticePreference, String> {
    let Some(patch) = patch.as_object().filter(|p| !p.is_empty()) else { return Err("nothing to update".into()) };
    let mut next = current.clone();
    for (key, value) in patch {
        match key.as_str() {
            "mac" => next.mac = value.as_bool().ok_or("mac must be a boolean")?,
            "phone" => next.phone = value.as_bool().ok_or("phone must be a boolean")?,
            "sound" => patch_sound(&mut next.sound, value.as_object().ok_or("sound must be an object")?, notice)?,
            other => return Err(format!("unknown field: {other}")),
        }
    }
    Ok(next)
}

fn patch_sound(sound: &mut SoundPreference, patch: &Map<String, Value>, notice: NoticeType) -> Result<(), String> {
    for (key, value) in patch {
        match key.as_str() {
            "on" => sound.on = value.as_bool().ok_or("sound.on must be a boolean")?,
            "id" => {
                let id = value.as_str().and_then(notice_sound_id_of);
                sound.sound.id = id.ok_or_else(|| format!("sound.id must be one of: {}, {OWN_SOUND_ID}", NOTICE_SOUND_IDS.join(", ")))?.into();
            }
            "volume" => sound.sound.volume = whole_in(value, 0, 100).ok_or("sound.volume must be a whole number from 0 to 100")?,
            "repeat" => {
                sound.sound.repeat = whole_in(value, 1, NOTICE_REPEAT_MAX).ok_or_else(|| format!("sound.repeat must be a whole number from 1 to {NOTICE_REPEAT_MAX}"))?;
            }
            "quietHours" => {
                let quiet = quiet_hours_of(value);
                if !value.is_null() && quiet.is_none() {
                    return Err("sound.quietHours must be null or { from: \"22:00\", to: \"08:00\", tz? }".into());
                }
                sound.quiet_hours = quiet;
            }
            "againMin" => {
                if notice != NoticeType::Decide {
                    return Err("sound.againMin is for decide only".into());
                }
                let minutes = DECIDE_AGAIN_MINUTES.into_iter().find(|m| value.as_f64() == Some(*m as f64));
                if !value.is_null() && minutes.is_none() {
                    return Err("sound.againMin must be null or one of: 2, 5, 15".into());
                }
                sound.again_min = minutes;
            }
            other => return Err(format!("unknown field: sound.{other}")),
        }
    }
    Ok(())
}

pub fn write_notice_preference(db: &Connection, person_id: &str, notice: NoticeType, p: &NoticePreference, now_iso: &str) -> topics_server_core::rusqlite::Result<()> {
    let quiet = p.sound.quiet_hours.as_ref();
    db.execute(
        "INSERT OR REPLACE INTO notice_preferences
           (person_id, type, mac, phone, sound, sound_id, sound_volume, sound_repeat, quiet_from, quiet_to, quiet_tz, sound_again_min, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        params![
            person_id,
            notice.as_str(),
            p.mac,
            p.phone,
            p.sound.on,
            p.sound.sound.id,
            p.sound.sound.volume,
            p.sound.sound.repeat,
            quiet.map(|q| q.from.as_str()),
            quiet.map(|q| q.to.as_str()),
            quiet.and_then(|q| q.tz.as_deref()),
            p.sound.again_min,
            now_iso
        ],
    )?;
    Ok(())
}
