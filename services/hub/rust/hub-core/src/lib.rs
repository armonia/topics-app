//! hub-core come libreria: i moduli che il binario `hub-core` e il servizio `hub-service` condividono
//! (stessa logica di ritmo, coda, «Ti aspetta» e feedback, scritta una volta sola).
pub mod api;
pub mod attesa;
pub mod conf;
pub mod datep;
pub mod feedback;
pub mod fuso;
pub mod js;
pub mod pacing;
pub mod route;
pub mod store;
pub mod v8sort;
pub mod wire;
