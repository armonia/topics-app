//! `shared/project-keys.ts`: the `ui_state` keys of a project.

pub const PROJECT_PANES_PREFIX: &str = "topics-project-panes-";
pub const PROJECT_LAYOUT_PREFIX: &str = "topics-project-layout-";

/// djb2 over UTF-16 units in 32 signed bits, the absolute value in base 36.
pub fn project_hash(project_path: &str) -> String {
    let mut hash: i32 = 0;
    for unit in project_path.encode_utf16() {
        hash = i32::from(unit).wrapping_add(hash.wrapping_shl(5).wrapping_sub(hash));
    }
    base36(hash.unsigned_abs())
}

pub(crate) fn base36(mut n: u32) -> String {
    let mut out = Vec::new();
    loop {
        out.push(char::from_digit(n % 36, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.iter().rev().collect()
}

pub fn project_panes_key(project_path: &str) -> String {
    format!("{PROJECT_PANES_PREFIX}{}", project_hash(project_path))
}
