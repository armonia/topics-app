//! Slice S10, the browser pane: the engine (`native/server-browser`) as the
//! route layer of the pane reaches it. It claims no route itself.

pub use topics_server_browser::slice::{engine, engine_registry};
pub use topics_server_browser::{BrowserEngine, EngineHooks};
