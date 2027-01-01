//! `server/notices/routing.ts`: the one decision of whether a notice leaves and
//! where it goes.

use topics_server_metering::schedule::deliver::settings::{is_quiet_now, QuietHours};

use super::types::{NoticeRoute, NoticeSound};

#[derive(Debug, Clone, PartialEq)]
pub struct SoundPreference {
    pub sound: NoticeSound,
    pub on: bool,
    pub quiet_hours: Option<QuietHours>,
    /// «decide» only: minutes before an unanswered question rings again (`decide_reminder`).
    pub again_min: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NoticePreference {
    pub mac: bool,
    pub phone: bool,
    pub sound: SoundPreference,
}

impl Default for NoticePreference {
    /// How notices went before the preferences existed: everywhere, with the one tone.
    fn default() -> Self {
        Self { mac: true, phone: true, sound: SoundPreference { sound: NoticeSound::default(), on: true, quiet_hours: None, again_min: None } }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct NoticeDecision {
    /// The windows are told.
    pub announce: bool,
    /// A push leaves, to the devices of the channels in `route`.
    pub push: bool,
    pub route: NoticeRoute,
}

/// `silenced`: muted or archived. `born_seen`: the person has it in front.
/// `device_zone` is the zone of quiet hours that name none.
pub fn route_notice(silenced: bool, born_seen: bool, preference: &NoticePreference, at_ms: i64, device_zone: &str) -> NoticeDecision {
    if silenced {
        return NoticeDecision { announce: false, push: false, route: NoticeRoute { mac: false, phone: false, sound: None } };
    }
    let SoundPreference { sound, on, quiet_hours, .. } = &preference.sound;
    // The quiet hours stop the sound alone. A zone that cannot be read errs towards the sound.
    let quiet = is_quiet_now(quiet_hours.as_ref(), at_ms, device_zone).unwrap_or(false);
    NoticeDecision {
        announce: true,
        push: !born_seen,
        route: NoticeRoute { mac: preference.mac, phone: preference.phone, sound: (*on && !quiet).then(|| sound.clone()) },
    }
}
