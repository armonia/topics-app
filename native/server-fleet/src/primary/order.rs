//! The person's order behind a move of the primary. A node token is a file every
//! process of the user reads, so an epoch declared over the network proves
//! nothing: above 1 it is believed only with the order the person signed, and
//! each computer checks it with keys an administrator installed or a passkey.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::role::{RequestHeaders, Vouches};

pub const PRIMARY_PROOF_HEADER: &str = "x-topics-primary-proof";
/// The commands whose signature moves an epoch.
const TARGETS: [&str; 3] = ["/__daemon/primary-claim", "/__daemon/primary-switch", "/__daemon/primary-reclaim"];
const LIMIT: usize = 8 * 1024;

/// One signed request of the person, kept byte for byte.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Order {
    pub target: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passkey: Option<String>,
}

/// What an order must say for one move: the epoch it makes, the computer that
/// takes it and its host name.
pub fn order_fields(epoch: i64, primary: &str, host: &str) -> Value {
    json!({ "epoch": epoch, "primary": primary, "host": host })
}

impl Order {
    fn said(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }

    /// Whether the person ordered exactly `epoch` for `primary`.
    pub fn names(&self, epoch: i64, primary: &str) -> bool {
        let said = self.said();
        TARGETS.contains(&self.target.as_str()) && said["epoch"].as_i64() == Some(epoch) && said["primary"].as_str() == Some(primary)
    }

    pub fn host(&self) -> Option<String> {
        self.said()["host"].as_str().map(str::to_string)
    }

    pub fn encode(&self) -> String {
        base64::engine::general_purpose::STANDARD.encode(serde_json::to_vec(self).unwrap_or_default())
    }

    pub fn decode(text: &str) -> Option<Self> {
        let raw = (text.len() <= LIMIT).then(|| base64::engine::general_purpose::STANDARD.decode(text.trim()).ok())??;
        serde_json::from_slice(&raw).ok()
    }

    pub fn from_headers(req: &dyn RequestHeaders) -> Option<Self> {
        Self::decode(&req.header(PRIMARY_PROOF_HEADER)?)
    }
}

/// The rule of a server: the order names this very move and `signed` says one of
/// the person's keys made it.
pub fn vouches_signed(signed: impl Fn(&Order) -> bool + Send + Sync + 'static) -> Vouches {
    Box::new(move |epoch, primary, order| order.is_some_and(|o| o.names(epoch, primary) && signed(o)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn order(target: &str, body: Value) -> Order {
        Order { target: target.into(), body: body.to_string(), signature: Some("s".into()), passkey: None }
    }

    /// @covers RUSTSRV-31
    #[test]
    fn an_order_vouches_only_for_the_move_it_names() {
        let claim = order("/__daemon/primary-claim", order_fields(2, "node", "node.test"));
        assert_eq!(Order::decode(&claim.encode()), Some(claim.clone()));
        let vouches = vouches_signed(|_| true);
        assert!(vouches(2, "node", Some(&claim)));
        assert!(!vouches(999, "node", Some(&claim)) && !vouches(2, "other", Some(&claim)) && !vouches(2, "node", None));
        assert!(!vouches_signed(|_| false)(2, "node", Some(&claim)), "an order nobody signed");
        let release = order("/__daemon/primary-release", order_fields(2, "node", "node.test"));
        assert!(!vouches(2, "node", Some(&release)));
    }
}
