//! What may land with nobody looking, by PLACE: everything technical. A person
//! judges only what a person can: what is seen, what reaches people, security and
//! money, the dependencies, and the judge itself.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::bytes::Regex;
use serde::Serialize;

use crate::ports::PersonPath;

/// True of any repository; what is specific to one is in the board's own rules.
/// JavaScript's `share(?!d(\/|$))` and `auth(?!or)` are written out: this engine
/// has no lookahead.
pub(super) static GENERIC_PLACES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"(^|/)node_modules/", "dependencies"),
        (r"(?i)\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|html)$", "interface"),
        (r"(?i)^(README|LICENSE|PRIVACY|SECURITY|THIRD-PARTY-NOTICES)(\.|$)", "public text"),
        (r"(^|/)\.gitattributes$", "the judge"),
        (r"(?i)(^|/)(Dockerfile|docker-compose[^/]*\.ya?ml)$", "release or infrastructure"),
        (r"(?i)push|presence|discord|notif|mail|channel|voice|whatsapp|telegram|share([^d]|d[^/]|$)|guest", "reaches a person"),
        (
            r"(?i)auth([^o]|o[^r]|o?$)|token|secret|crypt|creds?(\b|_|-|\.)|credential|permission|sandbox|relay|agent-env|child-env|licen[cs]|licenza|billing|stripe|pricing", // allow-italian: a file name the rule looks for
            "security or money",
        ),
        (
            r"(^|/)(package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bunfig\.toml|Cargo\.(toml|lock)|go\.(mod|sum)|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Gemfile(\.lock)?|composer\.(json|lock))$",
            "dependencies or runner",
        ),
        (CI_FOLDER, "the judge"),
        (r"(^|/)(\.gitlab-ci\.ya?ml|Jenkinsfile|azure-pipelines\.ya?ml)$", "the judge"),
        (r"(^|/)(__snapshots__|[^/]*-snapshots)/|\.snap$", "the judge"),
    ]
    .into_iter()
    .filter_map(|(pattern, why)| Some((bytes(pattern)?, why)))
    .collect()
});

const CI_FOLDER: &str = r"^(\.github|\.gitlab|\.circleci|\.buildkite)/";

static TEST_FILE: LazyLock<Option<Regex>> = LazyLock::new(|| bytes(r"\.(test|spec)\.[jt]sx?$"));
static IN_CI_FOLDER: LazyLock<Option<Regex>> = LazyLock::new(|| bytes(CI_FOLDER));

/// ASCII case and classes, as a JavaScript pattern without the `u` flag.
fn bytes(pattern: &str) -> Option<Regex> {
    Regex::new(&format!("(?s-u){pattern}")).ok()
}

/// Why a file is a person's to look at; `None` when it may land with nobody
/// looking. `extra` = the board's own paths.
pub fn person_place(path: &str, extra: &[PersonPath]) -> Option<String> {
    let is = |pattern: &Option<Regex>| {
        pattern
            .as_ref()
            .is_some_and(|p| p.is_match(path.as_bytes()))
    };
    // A test is a test wherever it lives, except inside the CI configuration.
    if is(&TEST_FILE) && !is(&IN_CI_FOLDER) {
        return None;
    }
    if let Some((_, why)) = GENERIC_PLACES
        .iter()
        .find(|(pattern, _)| pattern.is_match(path.as_bytes()))
    {
        return Some((*why).to_owned());
    }
    extra
        .iter()
        .find(|p| bun_glob::matches(&p.pattern, path))
        .map(|p| p.why.clone())
}

pub fn may_land_alone_by_place(path: &str, extra: &[PersonPath]) -> bool {
    person_place(path, extra).is_none()
}

/// Who must look at a delivery.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DeliveryTier {
    Alone,
    Person,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DeliveryReading {
    pub tier: DeliveryTier,
    /// The files that make it a person's.
    pub files: Vec<String>,
}

/// One file in a person's place makes the whole delivery a person's. `judged` =
/// the files the bar's own configuration names, never "alone".
pub fn classify_delivery(
    files: &[String],
    judged: &HashSet<String>,
    extra: &[PersonPath],
) -> DeliveryReading {
    let person: Vec<String> = files
        .iter()
        .filter(|f| judged.contains(*f) || !may_land_alone_by_place(f, extra))
        .cloned()
        .collect();
    let tier = if person.is_empty() {
        DeliveryTier::Alone
    } else {
        DeliveryTier::Person
    };
    DeliveryReading {
        tier,
        files: person,
    }
}
