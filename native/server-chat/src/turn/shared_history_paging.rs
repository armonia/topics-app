//! `shared/history-paging.ts`: how a chat's history is paged.

pub const HISTORY_FIRST_PAGE: usize = 40;
pub const HISTORY_PAGE_MAX_BYTES: usize = 256 * 1024;
/// The `limit` that means "the whole thread".
pub const HISTORY_FETCH_ALL: usize = 0;
pub const OLDER_STAGE_SCREENS: u32 = 6;
pub const OLDER_MERGE_SCREENS: u32 = 2;
