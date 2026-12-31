//! `shared/notice-routing.ts`: the words server and client share.

use serde::{Deserialize, Serialize};

/// The bell's own groups, in the order the person reads them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoticeType {
    Decide,
    Broken,
    Quota,
    Look,
    Finished,
}

pub const NOTICE_TYPES: [NoticeType; 5] = [NoticeType::Decide, NoticeType::Broken, NoticeType::Quota, NoticeType::Look, NoticeType::Finished];

impl NoticeType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Decide => "decide",
            Self::Broken => "broken",
            Self::Quota => "quota",
            Self::Look => "look",
            Self::Finished => "finished",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        NOTICE_TYPES.into_iter().find(|t| t.as_str() == value)
    }
}

/// `noticeTypeOfSubject`. `needs_you`: the subject waits on the person.
pub fn notice_type_of_subject(subject: &str, needs_you: bool, failed: bool) -> NoticeType {
    if failed {
        NoticeType::Broken
    } else if needs_you {
        NoticeType::Decide
    } else if subject.starts_with("job:") {
        NoticeType::Broken
    } else {
        NoticeType::Finished
    }
}

/// The channels a device can be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoticeDeviceChannel {
    Mac,
    Phone,
}

/// Computers are the «Mac» channel; an unknown device is a phone.
pub fn notice_channel_of_device(user_agent: Option<&str>) -> NoticeDeviceChannel {
    let ua = user_agent.unwrap_or("").to_ascii_lowercase();
    // An iPhone says "like Mac OS X" and an Android says "Linux": phones first.
    if ["iphone", "ipad", "ipod", "android"].iter().any(|p| ua.contains(p)) {
        return NoticeDeviceChannel::Phone;
    }
    // `\bMac`: the word starts there.
    let mac = ua.match_indices("mac").any(|(at, _)| ua[..at].chars().next_back().is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_')));
    if mac || ["windows", "cros", "linux"].iter().any(|p| ua.contains(p)) {
        NoticeDeviceChannel::Mac
    } else {
        NoticeDeviceChannel::Phone
    }
}

/// The sounds one can pick, in the order they are offered; the client generates them.
pub const NOTICE_SOUND_IDS: [&str; 9] = ["glow", "drop", "wood", "chime", "string", "breath", "beacon", "steps", "classic"];
/// The person's own file.
pub const OWN_SOUND_ID: &str = "own";

/// `noticeSoundIdOf`: the sound a stored or received name stands for. The two
/// that left stand for the ones nearest to them.
pub fn notice_sound_id_of(name: &str) -> Option<&'static str> {
    match name {
        OWN_SOUND_ID => Some(OWN_SOUND_ID),
        "rise" => Some("chime"),
        "low" => Some("beacon"),
        _ => NOTICE_SOUND_IDS.into_iter().find(|id| *id == name),
    }
}

/// The one shape an own sound travels in: 16-bit mono WAV.
pub const NOTICE_SAMPLE_RATE: u32 = 44_100;
pub const OWN_SOUND_MAX_S: u32 = 5;
pub const OWN_SOUND_NAME_MAX: usize = 80;
pub const WAV_HEADER_BYTES: usize = 44;

pub const NOTICE_REPEAT_MAX: i64 = 5;

/// How often an unanswered «decide» may ring again, in minutes. Off unless chosen.
pub const DECIDE_AGAIN_MINUTES: [i64; 3] = [2, 5, 15];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NoticeSound {
    pub id: String,
    /// 0 to 100; 50 is as loud as the tone always was.
    pub volume: i64,
    pub repeat: i64,
}

impl Default for NoticeSound {
    fn default() -> Self {
        Self { id: "classic".into(), volume: 50, repeat: 1 }
    }
}

/// What the preferences say of one announce. `sound: null`: none.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NoticeRoute {
    pub mac: bool,
    pub phone: bool,
    pub sound: Option<NoticeSound>,
}
