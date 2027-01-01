//! Where a notice goes, per person and per type (`shared/notice-routing.ts`,
//! `server/notices/`).

pub mod decide_reminder;
pub mod own_sound;
pub mod person_announce;
pub mod preferences;
pub mod routing;
pub mod test_notice;
pub mod types;

#[cfg(test)]
pub(crate) mod tests;
