//! The size of a page the desktop pane hosts (`server/browser-host-viewport.ts`):
//! the Mac's own slot until another device uses the page, then that device's size.
//! Pure: the command to send, if any, is returned.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

#[derive(Default)]
struct State {
    sizes: HashMap<String, (i64, i64)>,
    /// Devices that lay the page out at their own size and never drive the host's.
    own: HashSet<String>,
    driver: Option<String>,
    /// The driver whose panes all left the screen, while nobody else used the page.
    away: Option<String>,
    /// What the host was last told: a size, or `None` for its own.
    told: Option<(i64, i64)>,
}

#[derive(Default)]
pub struct HostViewport {
    contexts: HashMap<String, State>,
}

/// What the host should show now, unless it is showing it already.
fn tell(state: &mut State) -> Option<Value> {
    let size = state.driver.as_ref().and_then(|d| state.sizes.get(d)).copied();
    // A driver of unknown size keeps what the host shows: its `resize` is on its way.
    if state.driver.is_some() && size.is_none() {
        return None;
    }
    if size == state.told {
        return None;
    }
    state.told = size;
    Some(match size {
        Some((width, height)) => json!({ "type": "host_viewport", "width": width, "height": height }),
        None => json!({ "type": "host_viewport" }),
    })
}

fn give_back(state: &mut State) -> Option<Value> {
    state.away = None;
    state.driver.take()?;
    tell(state)
}

impl HostViewport {
    pub fn note_size(&mut self, context: &str, device: &str, width: f64, height: f64) -> Option<Value> {
        if !(width > 0.0 && height > 0.0) {
            return None;
        }
        let state = self.contexts.entry(context.to_owned()).or_default();
        state.sizes.insert(device.to_owned(), (width.round() as i64, height.round() as i64));
        (state.driver.as_deref() == Some(device)).then(|| tell(state)).flatten()
    }

    pub fn note_remote_use(&mut self, context: &str, device: &str) -> Option<Value> {
        let state = self.contexts.entry(context.to_owned()).or_default();
        if state.own.contains(device) {
            return give_back(state);
        }
        state.driver = Some(device.to_owned());
        state.away = None;
        tell(state)
    }

    pub fn note_layout(&mut self, context: &str, device: &str, own: bool) -> Option<Value> {
        if !own {
            if let Some(state) = self.contexts.get_mut(context) {
                state.own.remove(device);
            }
            return None;
        }
        let state = self.contexts.entry(context.to_owned()).or_default();
        state.own.insert(device.to_owned());
        if state.away.as_deref() == Some(device) {
            state.away = None;
        }
        (state.driver.as_deref() == Some(device)).then(|| give_back(state)).flatten()
    }

    pub fn note_host_use(&mut self, context: &str) -> Option<Value> {
        give_back(self.contexts.get_mut(context)?)
    }

    pub fn note_viewer_gone(&mut self, context: &str, device: &str) -> Option<Value> {
        let state = self.contexts.get_mut(context)?;
        state.sizes.remove(device);
        state.own.remove(device);
        if state.away.as_deref() == Some(device) {
            state.away = None;
        }
        let mut command = None;
        if state.driver.as_deref() == Some(device) {
            state.driver = None;
            command = tell(state);
        }
        if state.sizes.is_empty() && state.own.is_empty() && state.driver.is_none() {
            self.contexts.remove(context);
        }
        command
    }

    pub fn note_viewer_hidden(&mut self, context: &str, device: &str) -> Option<Value> {
        let state = self.contexts.get_mut(context)?;
        if state.driver.as_deref() != Some(device) {
            return None;
        }
        state.driver = None;
        state.away = Some(device.to_owned());
        tell(state)
    }

    pub fn note_viewer_shown(&mut self, context: &str, device: &str) -> Option<Value> {
        let state = self.contexts.get_mut(context)?;
        if state.driver.is_some() || state.away.as_deref() != Some(device) {
            return None;
        }
        state.driver = Some(device.to_owned());
        state.away = None;
        tell(state)
    }

    /// A host declared itself, or came back: it starts at its own size.
    pub fn note_host_ready(&mut self, context: &str, used_while_away: bool) -> Option<Value> {
        let state = self.contexts.get_mut(context)?;
        state.told = None;
        if used_while_away {
            state.driver = None;
            state.away = None;
        }
        state.driver.is_some().then(|| tell(state)).flatten()
    }

    /// The server's Chromium took the context over: nobody drives a host. The sizes stay.
    pub fn forget(&mut self, context: &str) {
        if let Some(state) = self.contexts.get_mut(context) {
            state.driver = None;
            state.away = None;
            state.told = None;
        }
    }
}
