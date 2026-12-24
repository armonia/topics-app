//! A chat's sub-agents changed under it (`server/lib/subagent-wait-events.ts`).

type Observer = Box<dyn Fn(&str) + Send>;

/// One listener, as the source keeps.
#[derive(Default)]
pub struct SubagentWaitEvents {
    observer: Option<Observer>,
}

impl SubagentWaitEvents {
    pub fn observe(&mut self, listener: Option<Observer>) {
        self.observer = listener;
    }

    /// Never fails: a listener must not break a write.
    pub fn note_changed(&self, parent_session_key: Option<&str>) {
        let (Some(key), Some(observer)) = (parent_session_key.filter(|k| !k.is_empty()), self.observer.as_ref()) else {
            return;
        };
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| observer(key))).is_err() {
            eprintln!("[subagent-wait] observer failed");
        }
    }
}
