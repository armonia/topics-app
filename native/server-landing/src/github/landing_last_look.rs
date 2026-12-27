//! The last look before the automatic land merges: is the branch still at the
//! commit the bar measured, and does the automatic land still want this. Both are
//! read NOW: a card archived or asked something meanwhile must not be merged on
//! the strength of an older verdict.

use serde::Serialize;

use super::text::{head, trim};
use crate::ports::{timeouts, Runner};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct MergeStop {
    /// `not-as-measured` or `auto-land-stopped`.
    pub code: &'static str,
    pub reason: String,
}

/// `(sha)` to why the automatic land no longer wants it.
pub type StillWanted<'a> = &'a dyn Fn(&str) -> Result<Option<String>, String>;

/// `None` = go on. `pinned` is the full sha the bar measured.
pub fn last_look(
    runner: &dyn Runner,
    cwd: &str,
    branch: &str,
    pinned: &str,
    still_wanted: Option<StillWanted<'_>>,
) -> Option<MergeStop> {
    let tip = runner.git(
        cwd,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{branch}^{{commit}}"),
        ],
        timeouts::QUERY,
    );
    if tip.code != 0 || trim(&tip.stdout) != pinned {
        return Some(MergeStop {
            code: "not-as-measured",
            reason: format!("la punta di '{branch}' si è mossa mentre il land aspettava il suo turno (non è più {}): l'atterraggio automatico pubblica solo il commit che la barra ha misurato. Guardalo e premi «Landa su main»", head(pinned, 8)), // allow-italian: reason shown on the card
        });
    }
    let reason = match still_wanted?(pinned) {
        Ok(stop) => stop.filter(|s| !s.is_empty())?,
        Err(error) => format!("the last check failed: Error: {error}"),
    };
    Some(MergeStop {
        code: "auto-land-stopped",
        reason,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::{Command, Output};

    struct Tip(i32, &'static str);

    impl Runner for Tip {
        fn run(&self, _: &Command<'_>) -> Output {
            Output {
                code: self.0,
                stdout: format!("{}\n", self.1),
                stderr: String::new(),
            }
        }
    }

    #[test]
    fn a_moved_branch_a_withdrawn_wish_and_a_failed_check_all_stop_the_merge() {
        let look = |tip: Tip, wanted: Result<Option<String>, String>| {
            last_look(&tip, "/r", "b", "abc", Some(&|_| wanted.clone())).map(|s| s.code)
        };
        assert_eq!(look(Tip(0, "def"), Ok(None)), Some("not-as-measured"));
        assert_eq!(look(Tip(1, ""), Ok(None)), Some("not-as-measured"));
        assert_eq!(
            look(Tip(0, "abc"), Ok(Some("archived".into()))),
            Some("auto-land-stopped")
        );
        assert_eq!(
            look(Tip(0, "abc"), Err("db".into())),
            Some("auto-land-stopped")
        );
        assert_eq!(look(Tip(0, "abc"), Ok(None)), None);
    }
}
