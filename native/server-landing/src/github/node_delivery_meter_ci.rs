//! `services/node-review-gate.ts` and the `beforeSlot` half of the meter: GitHub has
//! often measured the very commit a node delivers, so its CI is read before a place is
//! taken. What is left to wait has a ceiling kept on the card, which a restart does not
//! start over.

use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use topics_server_core::js;

use super::{head, BeforeReview, MeteredCard, NodeDeliveryMeter};

/// The CI of a delivered commit, judged for its card.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeliveryCi {
    Green,
    Running,
    Unlisted,
    Absent,
    Unread,
    /// `red` is what the agent reads; `None`: the red is not the card's own.
    Red {
        red: Option<String>,
        failed: Vec<String>,
    },
}

pub trait CiFirst: Send + Sync {
    /// `fresh`: ask GitHub about this commit now, not the list shared by the waiting deliveries.
    fn ci(&self, task_id: &str, fresh: bool) -> Result<DeliveryCi, String>;
    /// The round that waits and the end of its wait, epoch ms.
    fn read_wait(&self, task_id: &str) -> Option<(String, i64)>;
    fn write_wait(&self, task_id: &str, wait: Option<(&str, i64)>);
    /// Pushes the delivered branch: GitHub lists no run for a commit nobody pushed.
    /// `Ok(Some)` is a refusal, and the conclusion of the landing acts on it.
    fn publish(&self, task_id: &str) -> Result<Option<String>, String>;
    /// How often a CI still running is read again.
    fn poll(&self) -> Duration;
}

/// At one read a minute, 60 deliveries waiting spent more than GitHub's 5000 requests an hour.
pub const CI_WAIT_POLL: Duration = Duration::from_secs(3 * 60);
/// On the key of a round that already got a place: its ceiling was moved once for the measure.
const SLOT_MARK: &str = "#slot";
/// A push that has not answered by now is left behind.
const PUBLISH_CEILING: Duration = Duration::from_secs(3 * 60);
/// Reads a pushed commit may stay without a listed run before it counts as having no CI.
const UNLISTED_POLLS: u32 = 2;
/// A run appears seconds after the push: those reads do not wait the whole poll.
const UNLISTED_SETTLE: Duration = Duration::from_secs(60);
/// The longest a wait goes without looking at the shutdown.
pub(super) const NAP: Duration = Duration::from_millis(500);

pub(super) enum First {
    Done(BeforeReview),
    /// Measure here, giving up on the line at this epoch ms.
    Queue(Option<i64>),
}

fn round_key(card: &MeteredCard) -> String {
    format!(
        "{}:{}",
        card.node_run_id.as_deref().unwrap_or(""),
        card.delivery_commit.as_deref().unwrap_or("")
    )
}

fn millis(duration: Duration) -> i64 {
    i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
}

/// What is left until `until`, in epoch ms.
pub(super) fn left(until: i64) -> Duration {
    Duration::from_millis(u64::try_from(until.saturating_sub(js::now_ms())).unwrap_or(0))
}

impl NodeDeliveryMeter {
    /// The end of this round's wait, read from the card or written there the first time it waits.
    fn wait_deadline(
        &self,
        gate: &dyn CiFirst,
        task_id: &str,
        ceiling: Option<Duration>,
    ) -> Option<i64> {
        let (card, ceiling) = (self.ports.card(task_id)?, ceiling?);
        let key = round_key(&card);
        if let Some((_, until)) = gate
            .read_wait(task_id)
            .filter(|(kept, _)| kept.strip_suffix(SLOT_MARK).unwrap_or(kept) == key)
        {
            return Some(until);
        }
        let until = js::now_ms().saturating_add(millis(ceiling));
        gate.write_wait(task_id, Some((&key, until)));
        Some(until)
    }

    /// The round got its place: the card allows the measure its own ceiling, once per round. A
    /// restart in the middle of it finds it there, and restarts cannot keep pushing it forward.
    pub(super) fn extend_for_measure(
        &self,
        gate: &dyn CiFirst,
        task_id: &str,
        ceiling: Option<Duration>,
    ) {
        let (Some(card), Some(ceiling)) = (self.ports.card(task_id), ceiling) else {
            return;
        };
        let key = format!("{}{SLOT_MARK}", round_key(&card));
        if gate.read_wait(task_id).is_none_or(|(kept, _)| kept != key) {
            gate.write_wait(
                task_id,
                Some((&key, js::now_ms().saturating_add(millis(ceiling)))),
            );
        }
    }

    fn publish_for_ci(&self, gate: &Arc<dyn CiFirst>, task_id: &str) {
        let (answer, heard) = mpsc::channel();
        let (gate, id) = (gate.clone(), task_id.to_owned());
        std::thread::spawn(move || {
            let _ = answer.send(gate.publish(&id));
        });
        let refusal = match heard.recv_timeout(PUBLISH_CEILING) {
            Ok(Ok(refusal)) => refusal,
            Ok(Err(error)) => Some(error),
            Err(mpsc::RecvTimeoutError::Timeout) => Some("the push did not answer in time".into()),
            Err(mpsc::RecvTimeoutError::Disconnected) => Some("the push stopped".into()),
        };
        if let Some(refusal) = refusal.filter(|r| !r.is_empty()) {
            self.log(
                task_id,
                &format!("ramo non pubblicato prima della CI: {refusal}"),
            ); // allow-italian: same line as Bun
        }
    }

    /// Sleeps, and answers `false` when the server started to stop.
    fn rest(&self, time: Duration) -> bool {
        let end = Instant::now() + time;
        loop {
            if self.ports.stopping() {
                return false;
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return true;
            }
            std::thread::sleep(left.min(NAP));
        }
    }

    /// GitHub first, a place only when it has nothing to say.
    pub(super) fn ask_ci_first(
        &self,
        gate: &Arc<dyn CiFirst>,
        task_id: &str,
        ceiling: Option<Duration>,
    ) -> First {
        let poll = gate.poll();
        let settle = poll.min(UNLISTED_SETTLE);
        let (mut wait_said, mut published, mut first, mut was_running) =
            (false, false, true, false);
        let mut unlisted_since: Option<Instant> = None;
        let mut until: Option<i64> = None;
        loop {
            let card = self.ports.card(task_id).filter(MeteredCard::in_delivery);
            let Some(commit) = card
                .and_then(|c| c.delivery_commit)
                .filter(|c| !c.is_empty())
            else {
                return First::Done(BeforeReview::NotMeasured);
            };
            // The first answer, and the one at the ceiling, are about this commit as it stands now.
            let fresh = std::mem::take(&mut first) || until.is_some_and(|u| js::now_ms() >= u);
            let ci = gate.ci(task_id, fresh).unwrap_or_else(|error| {
                self.log(task_id, &format!("CI di GitHub non letta: {error}")); // allow-italian: same line as Bun
                DeliveryCi::Unread
            });
            // The delivery moved while GitHub answered: the answer is about another commit.
            if self
                .ports
                .card(task_id)
                .and_then(|c| c.delivery_commit)
                .as_deref()
                != Some(commit.as_str())
            {
                continue;
            }
            if ci == DeliveryCi::Unlisted && !published {
                published = true;
                self.publish_for_ci(gate, task_id);
                continue;
            }
            let short = head(&commit, 8);
            match &ci {
                DeliveryCi::Green => {
                    self.give_up(
                        task_id,
                        &format!(
                            "CI di GitHub verde su `{short}`: va in review senza rimisurarla qui"
                        ),
                    ); // allow-italian: note on the card
                    gate.write_wait(task_id, None);
                    return First::Done(BeforeReview::Pass);
                }
                DeliveryCi::Red { red, failed } => {
                    if red.is_none() {
                        self.give_up(task_id, &format!("CI di GitHub rossa su `{short}` ({}), ma il rosso è ereditato da main: non torna all'agente", failed.join(", ")));
                        // allow-italian: note on the card
                    }
                    gate.write_wait(task_id, None);
                    return First::Done(red.clone().map_or(BeforeReview::Pass, BeforeReview::Red));
                }
                _ => {}
            }
            until = self.wait_deadline(gate.as_ref(), task_id, ceiling);
            if until.is_some_and(|u| js::now_ms() >= u) {
                let state = if ci == DeliveryCi::Running {
                    "è ancora in corso"
                } else {
                    "non dà un esito"
                }; // allow-italian: words of a note on the card
                self.give_up(task_id, &format!("attesa prima della review oltre il tetto: la CI di GitHub su `{short}` {state}, va in review senza la misura")); // allow-italian: note on the card
                return First::Done(BeforeReview::Pass);
            }
            // A commit just pushed has no run listed for a few seconds: not yet a commit with no CI.
            let not_yet_listed = ci == DeliveryCi::Unlisted
                && unlisted_since.get_or_insert_with(Instant::now).elapsed()
                    < settle * UNLISTED_POLLS;
            // One read GitHub does not answer does not end the wait for a CI seen running.
            was_running = ci == DeliveryCi::Running || (ci == DeliveryCi::Unread && was_running);
            if !was_running && !not_yet_listed {
                return First::Queue(until);
            }
            if ci == DeliveryCi::Running && !std::mem::replace(&mut wait_said, true) {
                let end = until
                    .map(|u| format!(" fino alle {}Z", js::iso_time(u).get(11..16).unwrap_or("")))
                    .unwrap_or_default(); // allow-italian: words of a note on the card
                self.give_up(task_id, &format!("CI di GitHub in corso su `{short}`: la aspetto senza occupare un posto di misura{end}"));
                // allow-italian: note on the card
            }
            let pause = if not_yet_listed { settle } else { poll };
            if !self.rest(until.map_or(pause, |u| pause.min(left(u)))) {
                return First::Done(BeforeReview::NotMeasured);
            }
        }
    }
}
