//! One viewport for N viewers: whoever drives decides, so several screens never
//! fight over the page size. `browser-viewport-arbiter.ts` and `-wiring.ts`.

use std::collections::{HashMap, HashSet};

pub const LOOPBACK_OWNER: &str = "owner@loopback";

#[derive(Debug, Clone, Default)]
pub struct ViewportSocket {
    pub id: String,
    pub device_id: Option<String>,
    pub client_id: Option<String>,
    pub remote: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Client {
    pub socket: String,
    pub device: String,
    pub owner: Option<String>,
}

pub fn claimant_of(s: &ViewportSocket) -> Client {
    let owner = s.device_id.clone().or_else(|| (!s.remote).then(|| LOOPBACK_OWNER.to_owned()));
    let device = match (&owner, s.client_id.as_deref().filter(|c| !c.is_empty())) {
        (Some(o), Some(c)) if !o.is_empty() => format!("{o}/{c}"),
        _ => owner.clone().unwrap_or_else(|| s.id.clone()),
    };
    Client { socket: s.id.clone(), device, owner }
}

pub fn is_driving_input(action: &str) -> bool {
    matches!(action, "click" | "type" | "scroll" | "keypress")
}

#[derive(Default)]
struct Ctx {
    seen: Vec<String>,
    viewers: HashMap<String, HashSet<String>>,
    sockets: HashSet<String>,
    attached: HashMap<String, HashSet<String>>,
    /// Lender to heir, in insertion order.
    succession: Vec<(String, String)>,
    owners: HashMap<String, String>,
    driver: Option<String>,
}

impl Ctx {
    fn present(&self, device: &str) -> bool {
        self.viewers.get(device).is_some_and(|s| !s.is_empty())
    }

    fn current(&self) -> Option<String> {
        if let Some(d) = self.driver.as_ref().filter(|d| self.present(d)) {
            return Some(d.clone());
        }
        self.seen.iter().find(|d| self.present(d)).cloned()
    }

    fn take_seat(&mut self, client: &Client) {
        let orphans: Vec<&String> = match &client.owner {
            Some(owner) => self.seen.iter().filter(|d| self.owners.get(*d) == Some(owner) && self.attached.get(*d).is_none_or(HashSet::is_empty)).collect(),
            None => Vec::new(),
        };
        let predecessor = orphans.iter().find(|d| Some(**d) == self.driver.as_ref()).or(orphans.first()).map(|d| (*d).clone());
        let Some(old) = predecessor else {
            self.seen.push(client.device.clone());
            return;
        };
        if let Some(at) = self.seen.iter().position(|d| *d == old) {
            self.seen[at] = client.device.clone();
        }
        self.owners.remove(&old);
        self.viewers.remove(&old);
        for (_, heir) in &mut self.succession {
            if *heir == old {
                heir.clone_from(&client.device);
            }
        }
        self.succession.retain(|(l, _)| *l != old);
        self.succession.push((old.clone(), client.device.clone()));
        if self.driver.as_ref() == Some(&old) {
            self.driver = Some(client.device.clone());
        }
    }

    fn reclaim_seat(&mut self, client: &Client) -> bool {
        let Some(at) = self.succession.iter().position(|(l, _)| *l == client.device) else { return false };
        let heir = self.succession.remove(at).1;
        let Some(seat) = self.seen.iter().position(|d| *d == heir) else { return false };
        self.seen[seat] = client.device.clone();
        self.seen.push(heir.clone());
        if self.driver.as_ref() == Some(&heir) {
            self.driver = Some(client.device.clone());
        }
        true
    }
}

#[derive(Default)]
pub struct Arbiter {
    contexts: HashMap<String, Ctx>,
}

impl Arbiter {
    pub fn note_connect(&mut self, context: &str, client: &Client) {
        let s = self.contexts.entry(context.to_owned()).or_default();
        s.sockets.insert(client.socket.clone());
        s.attached.entry(client.device.clone()).or_default().insert(client.socket.clone());
        if !s.seen.contains(&client.device) && !s.reclaim_seat(client) {
            s.take_seat(client);
        }
        if let Some(owner) = &client.owner {
            s.owners.insert(client.device.clone(), owner.clone());
        }
        s.viewers.entry(client.device.clone()).or_default().insert(client.socket.clone());
    }

    /// A native executor is not a viewer: it has no say on the size.
    pub fn note_executor(&mut self, context: &str, client: &Client) {
        if let Some(v) = self.contexts.get_mut(context).and_then(|s| s.viewers.get_mut(&client.device)) {
            v.remove(&client.socket);
        }
    }

    pub fn note_input(&mut self, context: &str, client: &Client) {
        let Some(s) = self.contexts.get_mut(context) else { return };
        if !s.viewers.get(&client.device).is_some_and(|v| v.contains(&client.socket)) {
            return;
        }
        s.driver = Some(client.device.clone());
        s.succession.retain(|(_, heir)| *heir != client.device);
    }

    /// The device that now drives, when the departure changed it.
    pub fn note_disconnect(&mut self, context: &str, client: &Client) -> Option<String> {
        let s = self.contexts.get_mut(context)?;
        let before = s.current();
        s.sockets.remove(&client.socket);
        for map in [&mut s.attached, &mut s.viewers] {
            if let Some(set) = map.get_mut(&client.device) {
                set.remove(&client.socket);
                if set.is_empty() {
                    map.remove(&client.device);
                }
            }
        }
        if s.sockets.is_empty() {
            self.contexts.remove(context);
            return None;
        }
        s.current().filter(|after| Some(after) != before.as_ref())
    }

    pub fn can_resize(&self, context: &str, client: &Client) -> bool {
        let Some(s) = self.contexts.get(context) else { return true };
        s.viewers.get(&client.device).is_some_and(|v| v.contains(&client.socket)) && s.current().as_ref() == Some(&client.device)
    }

    pub fn driver_device(&self, context: &str) -> Option<String> {
        self.contexts.get(context)?.current()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Applied,
    Dropped,
    Noted,
}

/// A `resize` frame: note the driver first, then ask whether it may.
pub fn judge_resize(arbiter: &mut Arbiter, context: &str, socket: &ViewportSocket, driving: bool) -> Verdict {
    let client = claimant_of(socket);
    if driving {
        arbiter.note_input(context, &client);
    }
    if arbiter.can_resize(context, &client) { Verdict::Applied } else { Verdict::Dropped }
}

/// An `input` frame.
pub fn judge_input(arbiter: &mut Arbiter, context: &str, socket: &ViewportSocket, action: &str) -> Verdict {
    if is_driving_input(action) {
        arbiter.note_input(context, &claimant_of(socket));
    }
    Verdict::Noted
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sock(id: &str, device: &str) -> ViewportSocket {
        ViewportSocket { id: id.into(), device_id: Some(device.into()), client_id: None, remote: true }
    }

    #[test]
    fn first_seen_decides_until_another_drives() {
        let mut a = Arbiter::default();
        let (mac, phone) = (sock("1", "mac"), sock("2", "phone"));
        a.note_connect("c", &claimant_of(&mac));
        a.note_connect("c", &claimant_of(&phone));
        assert_eq!(judge_resize(&mut a, "c", &mac, false), Verdict::Applied);
        assert_eq!(judge_resize(&mut a, "c", &phone, false), Verdict::Dropped);
        judge_input(&mut a, "c", &phone, "click");
        assert_eq!(judge_resize(&mut a, "c", &mac, false), Verdict::Dropped);
        assert_eq!(a.note_disconnect("c", &claimant_of(&phone)), Some("mac".into()));
    }

    #[test]
    fn a_reloaded_window_takes_its_predecessor_seat() {
        let mut a = Arbiter::default();
        let old = ViewportSocket { id: "1".into(), client_id: Some("w1".into()), ..Default::default() };
        let other = sock("2", "phone");
        a.note_connect("c", &claimant_of(&old));
        a.note_connect("c", &claimant_of(&other));
        a.note_disconnect("c", &claimant_of(&old));
        let new = ViewportSocket { id: "3".into(), client_id: Some("w2".into()), ..Default::default() };
        a.note_connect("c", &claimant_of(&new));
        assert_eq!(a.driver_device("c"), Some("owner@loopback/w2".into()));
    }
}
