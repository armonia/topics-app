//! The map of what takes each disk of each machine (`services/disk-map-service.ts`
//! and its neighbours), behind `/api/disk-space/machines` and `/api/disk-space/map*`.
//!
//! The walk itself is `native/disk`. The files written in the data folder are the
//! ones Bun writes, so a server switched from one to the other keeps its history.

pub mod catalog;
pub mod peers;
pub mod round;
pub mod service;
pub mod volumes;
