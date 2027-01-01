//! SECURITY: the identity of a socket is checked once, at the upgrade, and this
//! one drives a page with its logins. Bun closes it when the device is revoked or
//! changes hands (`closeDeviceSockets`); nothing calls [`PaneHub::close_device`]
//! here yet, so a paired device's socket looks for itself, as the terminal's does.

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::Db;

use super::{PaneHub, Socket};

/// How often the socket of a paired device looks at what that device still is.
pub const STANDING_EVERY: Duration = Duration::from_secs(2);
const DEVICE_REVOKED: u16 = 4003;

/// What a device is now: revoked, whose, and whether that person owns this
/// server. `None`: the database could not be asked.
fn standing(db: &Db, device: &str) -> Option<String> {
    let device = device.to_owned();
    let found = db.read_blocking(move |c| {
        c.query_row(
            "SELECT json_array(d.revoked_at, d.person_id, p.revoked_at, io.person_id IS NOT NULL)
               FROM devices d
               LEFT JOIN people p ON p.id = d.person_id
               LEFT JOIN installation_owners io ON io.person_id = d.person_id AND d.access = 'full'
              WHERE d.id = ?",
            [device],
            |r| r.get::<_, String>(0),
        )
        .optional()
    });
    found.ok().map(|row| row.unwrap_or_else(|| "gone".to_owned()))
}

/// Of a [`standing`]: not revoked, and a live person who owns this server.
fn is_owner(standing: &str) -> bool {
    serde_json::from_str::<Value>(standing)
        .is_ok_and(|row| row[0].is_null() && row[1].as_str().is_some_and(|person| !person.is_empty()) && row[2].is_null() && row[3] == 1)
}

impl PaneHub {
    /// Where devices are looked up. Sockets opened before are not watched.
    pub fn watch_devices(&self, db: Db) {
        let _ = self.devices.set(db);
    }

    /// `false`: the socket is closed already and nothing of the page is for it.
    /// Called once the socket is registered, so that a revocation from now on finds it.
    pub(super) fn watch_standing(&self, socket: &Arc<Socket>) -> bool {
        let (Some(db), Some(device)) = (self.devices.get().cloned(), socket.info.device_id.clone()) else { return true };
        let admitted = standing(&db, &device);
        // SECURITY: the gate lets only an owner open this socket, and judged it
        // earlier: a right lost since then would be taken for the one admitted.
        if admitted.as_deref().is_some_and(|now| !is_owner(now)) {
            socket.close(DEVICE_REVOKED, "device revoked");
            return false;
        }
        let socket = Arc::downgrade(socket);
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + STANDING_EVERY, STANDING_EVERY);
        tokio::spawn(async move {
            loop {
                tick.tick().await;
                let Some(socket) = socket.upgrade().filter(|s| s.is_open()) else { return };
                let now = standing(&db, &device);
                if now.is_some() && now != admitted {
                    socket.close(DEVICE_REVOKED, "device revoked");
                    return;
                }
            }
        });
        true
    }
}
