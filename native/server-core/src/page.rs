//! `shared/list-page.ts`: one page of a list route (FEEDCOST-06).

use serde_json::Value;

/// The ceiling of one list body.
pub const LIST_BODY_CAP_BYTES: usize = 256 * 1024;
/// What the rows of one page may weigh: the ceiling minus room for the envelope.
pub const LIST_PAGE_BYTES: usize = 240 * 1024;
/// Pages are cut by count first, so a row that grows does not move every later page.
pub const LIST_PAGE_ROWS: usize = 100;

/// `?from=` as an offset; `None` for "not paged" (absent or not an offset).
pub fn parse_from(raw: Option<&str>) -> Option<usize> {
    let raw = raw?.trim();
    (!raw.is_empty() && raw.len() <= 9 && raw.bytes().all(|b| b.is_ascii_digit())).then(|| raw.parse().ok()).flatten()
}

fn bytes_of(row: &Value) -> usize {
    crate::js::stringify(row).len() + 1
}

/// The rows of the page that starts at `from`, and where the next one starts.
/// A page always holds a row, so a reader always moves forward.
pub fn take_page(rows: &[Value], from: usize) -> (&[Value], Option<usize>) {
    let start = from.min(rows.len());
    let (mut end, mut size) = (start, 0);
    while end < rows.len() && end - start < LIST_PAGE_ROWS {
        size += bytes_of(&rows[end]);
        if size > LIST_PAGE_BYTES && end > start {
            break;
        }
        end += 1;
    }
    (&rows[start..end], (end < rows.len()).then_some(end))
}

/// The newest rows that fit one page, oldest first as they came.
pub fn fit_newest(rows: &[Value]) -> &[Value] {
    let (mut start, mut size) = (rows.len(), 0);
    while start > 0 {
        size += bytes_of(&rows[start - 1]);
        if size > LIST_PAGE_BYTES && start < rows.len() {
            break;
        }
        start -= 1;
    }
    &rows[start..]
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn rows(count: usize, chars: usize) -> Vec<Value> {
        (0..count).map(|i| json!({ "id": i, "text": "x".repeat(chars) })).collect()
    }

    #[test]
    fn pages_stay_under_the_ceiling_and_lose_nothing() {
        let all = rows(350, 6000);
        let (mut from, mut seen) = (Some(0), 0);
        while let Some(at) = from {
            let (page, next) = take_page(&all, at);
            assert!(crate::js::stringify(&Value::Array(page.to_vec())).len() <= LIST_BODY_CAP_BYTES);
            seen += page.len();
            from = next;
        }
        assert_eq!(seen, 350);
    }

    #[test]
    fn a_row_larger_than_a_page_still_travels() {
        let all = rows(2, LIST_PAGE_BYTES);
        assert_eq!(take_page(&all, 0).1, Some(1));
        assert_eq!(fit_newest(&all).len(), 1);
        assert_eq!(take_page(&all, 9), (&all[2..], None));
    }

    #[test]
    fn the_newest_that_fit_are_the_tail() {
        let all = rows(200, 4000);
        let kept = fit_newest(&all);
        assert!(kept.len() > 20 && kept.len() < 200);
        assert_eq!(kept.last(), all.last());
    }

    #[test]
    fn only_an_offset_asks_for_pages() {
        assert_eq!(parse_from(Some("120")), Some(120));
        for raw in [None, Some(""), Some("-1"), Some("1.5"), Some("abc")] {
            assert_eq!(parse_from(raw), None);
        }
    }
}
