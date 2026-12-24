//! `deliver/owner-alert.ts`: one alert per scope and local day, never in quiet hours.

use std::sync::Arc;

use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::deliver::send::{SendRequest, Sender};
use crate::schedule::deliver::settings::{is_quiet_now, local_clock};
use crate::schedule::ports::Bell;
use crate::schedule::store::{self, Fail};
use crate::schedule::time::iso;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Raised {
    Sent,
    AlreadyToday,
    Quiet,
}

pub struct OwnerAlertRequest<'a> {
    pub subject: &'a str,
    pub scope: &'a str,
    pub title: &'a str,
    pub body: &'a str,
    pub job_id: Option<&'a str>,
}

pub struct OwnerAlert {
    pub sender: Arc<Sender>,
    pub bell: Arc<dyn Bell>,
}

impl OwnerAlert {
    /// The second value is what goes to the owner outside the app, for the
    /// caller to send off the database lock.
    pub fn raise(&self, db: &Connection, request: &OwnerAlertRequest) -> Result<(Raised, Option<SendRequest>), Fail> {
        let config = self.sender.settings();
        let at = self.sender.host.now_ms();
        let device = self.sender.host.device_zone();
        if is_quiet_now(config.quiet_hours.as_ref(), at, &device)? {
            return Ok((Raised::Quiet, None));
        }
        let (_, day) = local_clock(at, config.quiet_hours.as_ref().and_then(|q| q.tz.as_deref()), &device)?;
        let fresh = store::run(db, "INSERT INTO owner_alerts (scope, day, sent_at) VALUES (?, ?, ?) ON CONFLICT(scope, day) DO NOTHING", params![request.scope, day, iso(at)?])? == 1;
        if !fresh {
            return Ok((Raised::AlreadyToday, None));
        }
        let key = format!("alert:{}:{day}", request.scope);
        self.bell.notice(db, request.subject, request.title, request.body, &key);
        let outside = config.owner.map(|destination| SendRequest {
            key,
            kind: "alert".into(),
            text: format!("{}\n{}", request.title, request.body),
            destination,
            title: request.title.into(),
            job_id: request.job_id.unwrap_or("").into(),
            run_id: String::new(),
        });
        Ok((Raised::Sent, outside))
    }
}
