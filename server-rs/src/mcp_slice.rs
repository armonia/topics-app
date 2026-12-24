//! The routes of `native/server-mcp`: the transcript import and the MCP gateway.
//!
//! They need functions of other slices (`ports.rs` of that crate). Until those
//! are wired the slice is not registered, and both routes stay Bun's.

use std::sync::Arc;

use axum::Router;
use topics_server_core::{Ctx, Slice};
use topics_server_mcp::ports::{Ports, RoutePorts};

#[allow(dead_code)]
pub struct Mcp {
    pub ports: Arc<dyn Ports>,
    pub host: Arc<dyn RoutePorts>,
}

impl Slice for Mcp {
    fn id(&self) -> &str {
        "mcp"
    }

    fn router(&self) -> Router<Ctx> {
        topics_server_mcp::routes::router(self.ports.clone(), self.host.clone())
    }
}

/// The slice with its ports, once somebody provides them.
pub fn wired() -> Option<Box<dyn Slice>> {
    None
}
