//! What the primary computer needs from other slices. Every function here is
//! owned elsewhere today (`scripts/lib/db/db.ts`, `instance-files.ts`, the resume gate,
//! the secret store, the message codec): the integrator wires the real ones.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// `scripts/lib/db/db.ts`, the server process and the resume gate.
pub trait Host: Send + Sync {
    /// `setDatabaseReadOnly`.
    fn set_database_read_only(&self, on: bool);
    /// `selectRetiredDatabaseFile`.
    fn select_retired_database_file(&self, on: bool);
    /// `restartThisServerSoon`: a graceful restart a moment from now.
    fn restart_server(&self);
    /// `primaryAcquired` of the resume gate: wakes and resume sweep start now.
    fn primary_acquired(&self);
    /// `isQuietMode`.
    fn quiet_mode(&self) -> bool;
}

/// One entry of `INSTANCE_ENTRIES` (`scripts/lib/instance-files.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceEntry {
    /// `state`, `secrets`, `app-data`, `media`, `uploads`, `context-files`, `views`, `kept-transcripts`.
    pub kind: String,
    pub prefix: String,
    /// `state`, `secrets`, `app-data` or `data`.
    pub root: String,
    pub base: String,
    pub path: String,
    /// Regex sources for the part of a bundle name after the prefix.
    pub accept: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_root: Option<String>,
}

/// The files of an instance and the CLI transcripts.
pub trait InstanceFiles: Send + Sync {
    /// `INSTANCE_ENTRIES`, in the order the bundle lists them.
    fn entries(&self) -> Vec<InstanceEntry>;
    /// `ID_SEGMENT`.
    fn id_segment(&self) -> String;
    /// `findCliTranscript`.
    fn find_cli_transcript(&self, session_id: &str, projects_dir: &Path) -> Option<PathBuf>;
    /// `decodeCol` of a zstd blob (`shared/message-blob.ts`); `None` when it cannot be read.
    fn decode_column(&self, blob: &[u8]) -> Option<String>;
}

/// The secret store, read by name.
pub trait Secrets: Send + Sync {
    fn read(&self, name: &str) -> Option<String>;
}
