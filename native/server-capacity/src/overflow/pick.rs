//! Which machine takes a card (`server/services/dispatch-overflow.ts`).

use std::cmp::Ordering;
use std::sync::LazyLock;

use regex::Regex;

use super::machines::{machine_forbidden, MachineKind, OverflowMachine};
use super::text::{compare, filled, trim};
use super::Overflow;
use crate::js_compat::fixed;

/// What the overflow knows about one card when it chooses where to send it.
#[derive(Clone, Copy)]
pub struct OverflowChoice<'a> {
    pub cloud_credit: bool,
    pub cloud_paced: bool,
    /// The cloud, when it has a seat, before any node.
    pub cloud_first: bool,
    pub github_origin: bool,
    pub model: Option<&'a str>,
    /// Live cards on that machine.
    pub load: &'a dyn Fn(&str) -> f64,
    /// A machine with a breaker open is not chosen, online or not.
    pub wake_blocked: Option<&'a dyn Fn(&str) -> bool>,
    pub requires: Option<&'a [String]>,
    /// The card's predicted weight in MB; absent = the list price.
    pub card_mb: Option<f64>,
    /// `Date.now()`.
    pub now: f64,
}

/// What a sleeping node is asked before a wake probe.
#[derive(Clone, Copy)]
pub struct WakeChoice<'a> {
    pub model: Option<&'a str>,
    pub load: &'a dyn Fn(&str) -> f64,
    pub due: &'a dyn Fn(&str) -> bool,
    pub now: f64,
}

fn is_alias(model: &str) -> bool {
    matches!(model, "" | "auto" | "opus" | "sonnet" | "haiku")
}

/// Does the cloud run this model? Empty is its own default, otherwise a Claude
/// alias or a `claude-*` id, provider prefix allowed.
pub fn cloud_runs_model(selection: Option<&str>) -> bool {
    let chosen = trim(selection.unwrap_or("")).to_lowercase();
    let model = trim(chosen.rsplit(':').next().unwrap_or(""));
    let provider = chosen.split_once(':').map_or("", |(provider, _)| trim(provider));
    if !provider.is_empty() && !provider.starts_with("claude") {
        return false;
    }
    is_alias(model) || model.starts_with("claude-")
}

static MODEL_UNAVAILABLE: LazyLock<Regex> = LazyLock::new(|| {
    fixed(
        r"(?i-u)No coding agent is available for model|selected coding runtime (?u:[^\n\r\x{2028}\x{2029}])* cannot run model|is unavailable\. Connect it in Settings before starting the task",
    )
});

/// Is this text (or this error's message) a machine saying it has no agent for that model?
pub fn is_model_unavailable(text: Option<&str>) -> bool {
    text.is_some_and(|t| MODEL_UNAVAILABLE.is_match(t))
}

impl Overflow<'_> {
    /// Whether a machine has everything a declared card needs.
    pub fn fits_requires(&self, machine: &OverflowMachine, requires: Option<&[String]>) -> bool {
        requires.is_none_or(|requires| requires.is_empty() || self.nodes.missing(machine.capabilities.as_ref(), requires).is_empty())
    }

    /// Only a node that reported its models and a full id outside them, or a
    /// runtime the node did not report ready.
    pub fn machine_lacks_model(&self, machine: &OverflowMachine, selection: Option<&str>) -> bool {
        if machine.kind != MachineKind::Node {
            return false;
        }
        let picked = self.models.selection(selection.map(|s| trim(s).to_lowercase()).as_deref());
        let provider = filled(picked.provider.as_deref());
        if provider.is_some_and(|p| lacks_runtime(machine, p)) {
            return true;
        }
        let Some(models) = machine.models.as_ref().filter(|models| !models.is_empty()) else { return false };
        if provider.is_some_and(|p| !self.models.is_claude_provider(p)) {
            return false;
        }
        let model = trim(picked.model.as_deref().unwrap_or(""));
        !is_alias(model) && !models.iter().any(|id| id.to_lowercase() == model)
    }

    /// The order nodes are tried in: the OS, then the most free seats, then the
    /// id. The seats are counted at the list price even when the card has a
    /// predicted weight: Bun does the same.
    fn node_preference(&self, load: &dyn Fn(&str) -> f64, now: f64, a: &OverflowMachine, b: &OverflowMachine) -> Ordering {
        let free = |m: &OverflowMachine| self.effective_slots(m, load(&m.id), now, None) - load(&m.id);
        a.os_rank().cmp(&b.os_rank()).then_with(|| free(b).partial_cmp(&free(a)).unwrap_or(Ordering::Equal)).then_with(|| compare(&a.id, &b.id))
    }

    /// The machine a held card goes to: the cloud first when `cloud_first` says
    /// so, otherwise an online node with room, then the cloud when it can.
    pub fn pick<'m>(&self, machines: impl IntoIterator<Item = &'m OverflowMachine>, card: &OverflowChoice<'_>) -> Option<&'m OverflowMachine> {
        let online: Vec<_> = machines
            .into_iter()
            .filter(|m| {
                let load = (card.load)(&m.id);
                m.online
                    && load < self.effective_slots(m, load, card.now, card.card_mb)
                    && !card.wake_blocked.is_some_and(|blocked| blocked(&m.id))
                    && !self.machine_lacks_model(m, card.model)
            })
            .collect();
        let cloud_ok = card.cloud_credit && !card.cloud_paced && card.github_origin && cloud_runs_model(card.model);
        let cloud = online.iter().copied().find(|m| cloud_ok && m.kind == MachineKind::Cloud);
        if cloud.is_some() && card.cloud_first {
            return cloud;
        }
        let nodes = online.into_iter().filter(|m| m.kind == MachineKind::Node);
        nodes.min_by(|a, b| self.node_preference(card.load, card.now, a, b)).or(cloud)
    }

    /// The sleeping node worth a wake probe. It is never a target: the card goes there once it beats.
    pub fn pick_node_to_wake<'m>(&self, machines: &'m [OverflowMachine], card: &WakeChoice<'_>) -> Option<&'m OverflowMachine> {
        machines.iter().find(|m| {
            m.kind == MachineKind::Node && !m.online && m.wakeable == Some(true) && (card.due)(&m.id) && {
                let load = (card.load)(&m.id);
                load < self.effective_slots(m, load, card.now, None) && !self.machine_lacks_model(m, card.model)
            }
        })
    }

    /// Where a card pinned to a forbidden machine goes; nothing means this machine.
    pub fn pick_reassign_target<'m>(&self, machines: &'m [OverflowMachine], pinned_id: &str, card: &OverflowChoice<'_>) -> Option<&'m OverflowMachine> {
        self.pick(
            machines.iter().filter(|m| m.id != pinned_id && !machine_forbidden(m, card.wake_blocked) && self.fits_requires(m, card.requires)),
            card,
        )
    }
}

/// Fail closed: a node that did not report its runtimes is not trusted with one.
fn lacks_runtime(machine: &OverflowMachine, provider: &str) -> bool {
    !matches!(provider, "topics" | "claude-code") && !machine.runtimes.iter().flatten().any(|r| r.to_lowercase() == provider)
}

/// Is the project's origin on GitHub? No origin, or a lookup that fails, is no.
pub async fn github_origin_from<F, E>(origin: Option<&str>, resolve_slug: impl FnOnce(String) -> F) -> bool
where
    F: std::future::Future<Output = Result<Option<String>, E>>,
{
    let Some(origin) = filled(origin) else { return false };
    matches!(resolve_slug(origin.to_string()).await, Ok(Some(slug)) if !slug.is_empty())
}
