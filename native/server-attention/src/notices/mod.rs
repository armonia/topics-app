//! Where a notice goes: `server/notices/` and the words of
//! `shared/notice-routing.ts`. Only the reading side: the route that writes the
//! preferences, the push by device and the test notice are not here.

pub mod person_announce;
pub mod preferences;
pub mod routing;

#[cfg(test)]
mod tests;

/// The bell's own groups, in the order the person reads them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoticeType {
    Decide,
    Broken,
    Quota,
    Look,
    Finished,
}

impl NoticeType {
    pub const ALL: [NoticeType; 5] = [Self::Decide, Self::Broken, Self::Quota, Self::Look, Self::Finished];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Decide => "decide",
            Self::Broken => "broken",
            Self::Quota => "quota",
            Self::Look => "look",
            Self::Finished => "finished",
        }
    }

    pub fn parse(word: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|t| t.as_str() == word)
    }
}

/// `noticeTypeOfSubject`. `state` is an attention state; `failed`: its turn ended
/// in an error, so turning «finished» off does not hide it.
pub fn notice_type_of_subject(subject: &str, state: &str, failed: bool) -> NoticeType {
    if failed {
        NoticeType::Broken
    } else if state == "needs-you" {
        NoticeType::Decide
    } else if subject.starts_with("job:") {
        NoticeType::Broken
    } else {
        NoticeType::Finished
    }
}
