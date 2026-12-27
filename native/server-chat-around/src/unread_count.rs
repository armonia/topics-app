//! The increment of a topic's unread, with the one reading policy
//! (`server/lib/unread-count.ts`): an incoming message always raises it, except
//! on an archived topic.

use crate::ports::Unread;

/// Best effort: a failure is logged and the delivery that caused it goes on.
pub fn bump_unread_count(unread: &dyn Unread, topic_id: &str) {
    let bump = || -> Result<(), String> {
        if unread.is_archived(topic_id)? {
            return Ok(());
        }
        unread.bump_unread(topic_id)?;
        unread.announce(topic_id)
    };
    if let Err(error) = bump() {
        eprintln!("[topics] updateUnreadCount failed for {topic_id}: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct Fake {
        archived: bool,
        fail: bool,
        calls: RefCell<Vec<&'static str>>,
    }

    impl Unread for Fake {
        fn is_archived(&self, _: &str) -> Result<bool, String> {
            Ok(self.archived)
        }
        fn bump_unread(&self, _: &str) -> Result<(), String> {
            self.calls.borrow_mut().push("bump");
            if self.fail { Err("locked".into()) } else { Ok(()) }
        }
        fn announce(&self, _: &str) -> Result<(), String> {
            self.calls.borrow_mut().push("announce");
            Ok(())
        }
    }

    #[test]
    fn an_archived_topic_grows_no_badge_and_a_failed_bump_announces_nothing() {
        let run = |archived, fail| {
            let fake = Fake { archived, fail, calls: Default::default() };
            bump_unread_count(&fake, "t");
            fake.calls.into_inner()
        };
        assert_eq!(run(false, false), ["bump", "announce"]);
        assert!(run(true, false).is_empty());
        assert_eq!(run(false, true), ["bump"]);
    }
}
