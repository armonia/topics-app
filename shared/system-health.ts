export type HealthState = "ok" | "warn" | "error" | "off";

export type HealthSubsystemId =
  | "server"
  | "rust-front"
  | "pty-bridge"
  | "ai-bridge"
  | "browser-engines"
  | "relay"
  | "watcher"
  | "claude-cli"
  | "database";

export type HealthReason =
  | "ready"
  | "front-running"
  | "front-next-start"
  | "front-not-built"
  | "front-down"
  | "socket-ready"
  | "socket-missing"
  | "not-configured"
  | "not-connected"
  | "connected"
  | "watching"
  | "watcher-failed"
  | "not-installed"
  | "login-found-keychain"
  | "login-found-file"
  | "login-missing"
  | "browser-never-started"
  | "browser-running"
  | "browser-launch-failed"
  | "database-readable"
  | "timeout"
  | "probe-failed";

export interface HealthError {
  message: string;
  at: string;
}

export interface HealthSubsystem {
  id: HealthSubsystemId;
  state: HealthState;
  reason: HealthReason;
  params?: Record<string, string | number>;
  lastError?: HealthError;
}

