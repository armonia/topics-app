//! `shared/plan-decision.ts`: the words a plan approval is asked in. The server
//! only writes them; the readers of the answer run in the client.

pub const PLAN_APPROVE_LABEL: &str = "Approva ed esegui";
pub const PLAN_REJECT_LABEL: &str = "Rifiuta e riprova";
pub const PLAN_APPROVAL_QUESTION: &str = "Approvo questo piano?";
