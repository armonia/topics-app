//! `shared/credit-exhausted.ts`: the API's words for a spent quota or a broken
//! billing.

use std::sync::LazyLock;

use regex::Regex;

fn compile(pattern: &str) -> Option<Regex> {
    Regex::new(pattern).ok()
}

static CREDIT: LazyLock<Option<Regex>> =
    LazyLock::new(|| compile(r"(?i)credit balance is too low|purchase (?:more )?credits|plans (?:&|and) billing"));
// `(?-u:\b)`: the word boundary of a JavaScript regex without the `u` flag.
static BILLING: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile(r"(?i)(?-u:\b)(?:API error|HTTP|status) 402(?-u:\b)|payment required|billing verification failed|billing issue")
});

pub fn matches_credit_exhausted(text: &str) -> bool {
    CREDIT.as_ref().is_some_and(|r| r.is_match(text))
}

pub fn matches_billing_failed(text: &str) -> bool {
    BILLING.as_ref().is_some_and(|r| r.is_match(text))
}

/// A 400 that is a spent quota, not a bad request.
pub fn is_credit_exhausted(status: i64, body: &str) -> bool {
    status == 400 && matches_credit_exhausted(body)
}
