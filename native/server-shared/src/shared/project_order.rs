//! `shared/project-order.ts`: the order of project groups.

use std::cmp::Ordering;

use icu_collator::options::{CollatorOptions, Strength};
use icu_collator::{Collator, CollatorBorrowed};

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectOrderKey {
    pub project_id: String,
    pub name: String,
    /// Something in this project waits for the person.
    pub waiting: bool,
}

/// `new Intl.Collator("en", { sensitivity: "base" })`; English is the root order.
fn by_name() -> Option<CollatorBorrowed<'static>> {
    let mut options = CollatorOptions::default();
    options.strength = Some(Strength::Primary);
    Collator::try_new(Default::default(), options).ok()
}

pub fn compare_project_groups(a: &ProjectOrderKey, b: &ProjectOrderKey) -> Ordering {
    if a.waiting != b.waiting {
        return if a.waiting { Ordering::Less } else { Ordering::Greater };
    }
    // The root collation is compiled in: the fallback is never reached.
    let names = by_name().map_or_else(|| a.name.cmp(&b.name), |c| c.compare(&a.name, &b.name));
    names.then_with(|| crate::ports::js_text::cmp(&a.project_id, &b.project_id))
}

/// A sorted copy: `key_of` reads a group, the caller keeps its own shape.
pub fn sort_project_groups<T>(groups: Vec<T>, key_of: impl Fn(&T) -> ProjectOrderKey) -> Vec<T> {
    let mut keyed: Vec<(ProjectOrderKey, T)> = groups.into_iter().map(|g| (key_of(&g), g)).collect();
    keyed.sort_by(|a, b| compare_project_groups(&a.0, &b.0));
    keyed.into_iter().map(|(_, g)| g).collect()
}
