//! One OpenAI-compatible chat endpoint over the free LLM tiers, without a server
//! around it: the Rust twin of `server/providers/free-router/`.
//!
//! [`FreeRouter::chat`] tries the channels in order until one answers. Failover
//! happens only before the first byte of the answer; after it the stream is
//! forwarded as is.
//!
//! What the host hands in: the database ([`Database`]), the credentials, the
//! clock, the log and the upstream HTTP ([`Transport`], [`HttpTransport`] by
//! default). Nothing here is global.

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
mod channels;
mod js;
mod key_store;
mod keychain_import;
mod router;
mod transport;
mod usage;

pub use channels::{
    chain_for, free_channels, CapUnit, CredentialName, FreeCap, FreeChannel, FREE_ENDPOINT_ID,
};
pub use key_store::{read_free_credentials, save_free_credentials, KEYS_FILE};
pub use keychain_import::{
    import_free_keys_from_keychain, nim_env_file, read_env_file_value, security_keychain_reader,
    ImportOptions, ImportResult, KeychainReader, KeychainSource,
};
pub use router::{BenchReason, ChatBody, ChatError, ChatResponse, FreeRouter, FreeRouterDeps};
pub use transport::{
    BodyStream, BoxFuture, HttpTransport, Transport, TransportError, UpstreamRequest,
    UpstreamResponse,
};
pub use usage::{
    extract_usage, free_usage_report, neurons_estimate, utc_day, Database, DbError,
    FreeUsageChannel, FreeUsageReport, FreeUsageStore, SqlUsageStore, SqlValue, TokenUsage,
    UsageRow, USAGE_DAYS_KEPT,
};
