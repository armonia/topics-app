//! `server/notices/routing.ts`: the one decision of whether a notice leaves and
//! where it goes.

use serde::Serialize;
use topics_server_metering::schedule::deliver::settings::{is_quiet_now, QuietHours};

/// The sounds one can pick (`NOTICE_SOUNDS`).
pub const NOTICE_SOUND_IDS: [&str; 3] = ["classic", "rise", "low"];

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NoticeSound {
    pub id: String,
    /// 0 to 100; 50 is as loud as the tone always was.
    pub volume: i64,
    pub repeat: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SoundPreference {
    pub on: bool,
    pub sound: NoticeSound,
    pub quiet_hours: Option<QuietHours>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NoticePreference {
    pub mac: bool,
    pub phone: bool,
    pub sound: SoundPreference,
}

/// How notices went before the preferences existed: everywhere, with the one tone.
impl Default for NoticePreference {
    fn default() -> Self {
        let sound = NoticeSound { id: NOTICE_SOUND_IDS[0].into(), volume: 50, repeat: 1 };
        Self { mac: true, phone: true, sound: SoundPreference { on: true, sound, quiet_hours: None } }
    }
}

/// `NoticeRoute`: what the preferences say of one announce, as it travels.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NoticeRoute {
    pub mac: bool,
    pub phone: bool,
    /// `None`: not wanted, or inside its quiet hours.
    pub sound: Option<NoticeSound>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NoticeDecision {
    /// The windows are told.
    pub announce: bool,
    /// A push leaves.
    pub push: bool,
    pub route: NoticeRoute,
}

/// `routeNotice`. `silenced`: muted or archived. `born_seen`: the person has it
/// in front. `at` in ms; `device_zone` is the zone of quiet hours that name none.
pub fn route_notice(silenced: bool, born_seen: bool, preference: &NoticePreference, at: i64, device_zone: &str) -> NoticeDecision {
    if silenced {
        return NoticeDecision { announce: false, push: false, route: NoticeRoute { mac: false, phone: false, sound: None } };
    }
    let SoundPreference { on, sound, quiet_hours } = &preference.sound;
    // A zone that cannot be read is no quiet: the error goes towards the sound too many.
    let quiet = is_quiet_now(quiet_hours.as_ref(), at, device_zone).unwrap_or(false);
    NoticeDecision {
        announce: true,
        push: !born_seen,
        // The quiet hours stop the sound alone: the notice still arrives.
        route: NoticeRoute { mac: preference.mac, phone: preference.phone, sound: (*on && !quiet).then(|| sound.clone()) },
    }
}
