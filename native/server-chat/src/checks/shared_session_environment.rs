//! `shared/session-environment.ts`: what a session runs with, as the app shows it.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct McpServerStatus {
    pub name: String,
    /// `http`, `stdio` or unknown.
    pub transport: Option<String>,
    /// `ready`, `failed`, `excluded` or `needs-auth`.
    pub state: String,
    pub tools: Vec<String>,
    pub skills: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct McpFleetStatus {
    pub enabled: bool,
    pub mounting: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mounted: Option<bool>,
    pub source: Option<String>,
    pub servers: Vec<McpServerStatus>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionEnvMcpServer {
    pub name: String,
    pub transport: Option<String>,
    /// `mounted` or `excluded`.
    pub state: String,
    /// `bridge` or `inherited`.
    pub origin: String,
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionEnvHook {
    pub event: String,
    pub matcher: Option<String>,
    pub command: String,
    /// `user`, `project`, `local` or `topics`.
    pub source: String,
    pub file: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionEnvCommand {
    pub name: String,
    /// `command` or `skill`.
    pub kind: String,
    pub file: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionEnvPermissionRule {
    /// `allow`, `deny` or `ask`.
    pub effect: String,
    pub rule: String,
    pub source: String,
    pub file: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionEnvSettingsFile {
    pub path: String,
    pub source: String,
    pub exists: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionEnvMcp {
    /// `inherit` or `bridge-only`.
    pub policy: String,
    pub strict: bool,
    pub source: Option<String>,
    pub servers: Vec<SessionEnvMcpServer>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionEnvPermissions {
    pub mode: Option<String>,
    pub rules: Vec<SessionEnvPermissionRule>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEnvironment {
    pub provider: Option<String>,
    pub inherits: bool,
    pub mcp: SessionEnvMcp,
    pub hooks: Vec<SessionEnvHook>,
    pub commands: Vec<SessionEnvCommand>,
    pub permissions: SessionEnvPermissions,
    pub settings_files: Vec<SessionEnvSettingsFile>,
}
