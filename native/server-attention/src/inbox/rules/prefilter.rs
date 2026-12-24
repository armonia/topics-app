//! `server/mail/rules/prefilter.ts`: the filter before the model.

use std::sync::LazyLock;

use regex::Regex;

static AUTOMATIC_SENDER: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i-u:no-?reply|notifications?@|mailer-daemon|donotreply|do-not-reply)").ok());
static CRITICAL_SUBJECT: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?-u:\b)(?i-u:(?:limits?|quotas?|allowance|exceeded|used all|suspend(?-u:\w)*|paus(?:ed|ing)|suspension|sospe[sn](?-u:\w)*|", // allow-italian: subjects arrive in either language
        r"deactivat(?-u:\w)*|disattiv(?-u:\w)*|esaurit(?-u:\w)*|payment (?:failed|declined)|pagamento (?:non riuscito|rifiutato)))(?-u:\b)"
    ))
    .ok()
});

fn matches(re: &LazyLock<Option<Regex>>, text: &str) -> bool {
    re.as_ref().is_some_and(|re| re.is_match(text))
}

pub fn is_critical_subject(subject: &str) -> bool {
    matches(&CRITICAL_SUBJECT, subject)
}

/// True when the message must not be sent to the model at all.
pub fn skips_model(from: &str, subject: &str) -> bool {
    matches(&AUTOMATIC_SENDER, from) && !is_critical_subject(subject)
}
