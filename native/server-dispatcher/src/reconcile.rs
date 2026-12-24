//! `task-dispatcher-reconcile.ts`: boot and periodic sweep.

use std::rc::Rc;

use crate::engine::Engine;

#[derive(Default)]
pub struct ReconcileState {}

#[allow(unused_variables)]
impl Engine {
    /// `boot` = `reason: "boot"`; one pass at a time.
    pub async fn reconcile(self: &Rc<Self>, boot: bool) {
        todo!()
    }
}
