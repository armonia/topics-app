//! `server/lib/thread-skeleton.ts`: who comes after whom in a session's active
//! thread, without the contents.

use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, serde::Deserialize)]
pub struct SkeletonRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub branch_index: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SkeletonNode {
    /// Index into the rows that were walked.
    pub row: usize,
    pub sibling_count: usize,
    pub active_branch_index: i64,
}

/// Walks from the roots following the active branch of each level. `rows` come in
/// `sort_order`; `active_branch_of` is asked with `__root__` for the roots. A
/// cycle is cut. No recursion: a thread is as deep as it is long.
pub fn walk_active_thread(rows: &[SkeletonRow], active_branch_of: &dyn Fn(&str) -> Option<i64>, warn: &mut dyn FnMut(String)) -> Vec<SkeletonNode> {
    let mut children: HashMap<Option<&str>, Vec<usize>> = HashMap::new();
    for (i, row) in rows.iter().enumerate() {
        children.entry(row.parent_id.as_deref().filter(|p| !p.is_empty())).or_default().push(i);
    }
    let branch = |i: usize| rows.get(i).and_then(|r| r.branch_index).unwrap_or(0);
    for list in children.values_mut() {
        list.sort_by_key(|i| branch(*i));
    }

    let selected_under = |parent: Option<&str>, warn: &mut dyn FnMut(String)| -> Vec<(usize, usize)> {
        let Some(list) = children.get(&parent) else { return Vec::new() };
        let mut selected = list.clone();
        if list.len() > 1 {
            let active = active_branch_of(parent.unwrap_or("__root__")).unwrap_or(0);
            selected.retain(|i| branch(*i) == active);
            if selected.is_empty() {
                selected.extend(list.first());
            }
            if selected.len() > 1 {
                warn(format!("{} siblings share branch_index {active} under {}", selected.len(), parent.unwrap_or("__root__")));
            }
        }
        selected.into_iter().map(|i| (i, list.len())).collect()
    };

    let mut thread = Vec::new();
    let mut visited: HashSet<&str> = HashSet::new();
    let mut stack = selected_under(None, warn);
    stack.reverse();
    while let Some((i, sibling_count)) = stack.pop() {
        let Some(row) = rows.get(i) else { continue };
        if !visited.insert(&row.id) {
            warn(format!("cyclic message chain at {}", row.id));
            continue;
        }
        thread.push(SkeletonNode { row: i, sibling_count, active_branch_index: branch(i) });
        stack.extend(selected_under(Some(&row.id), warn).into_iter().rev());
    }
    thread
}
