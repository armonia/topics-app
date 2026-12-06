/**
 * What a new harness session reads before its first word, split into layers
 * (CTX-START-01), and the switches that shrink it (CTX-START-02).
 * `GET /api/harness-startup` answers `HarnessStartupResponse`; the System page
 * renders it. Declared once here so the client and the server cannot describe
 * the same answer two ways.
 */

/** The groups, in the order the page shows them. */
export const STARTUP_GROUPS = ["harness", "tools", "instructions", "memory", "listings", "style", "hooks", "prompt"] as const;
export type StartupGroup = (typeof STARTUP_GROUPS)[number];

/**
 * What a layer is. The client names the fixed ones (`harness`, `builtin-tools`,
 * `skills`, `deferred-tools`, `agents`, `prompt`) in the reader's language;
 * the others carry their own name in `label`.
 */
export type StartupLayerKind =
  | "harness"
  | "tool-server"
  | "builtin-tools"
  | "instruction-file"
  | "memory-index"
  | "skills"
  | "deferred-tools"
  | "agents"
  | "mcp-instructions"
  | "style"
  | "hook"
  | "prompt";

/** The harnesses the page can measure (CTX-START-03). Only `claude-code` has switches. */
export const STARTUP_HARNESSES = ["claude-code", "topics", "codex", "jcode"] as const;
export type StartupHarness = (typeof STARTUP_HARNESSES)[number];

export interface StartupLayer {
  /** Stable key: `tools:<server>`, `instructions:<path>`, `listings:skills`, `hooks:<label>`... */
  id: string;
  group: StartupGroup;
  kind: StartupLayerKind;
  /** A name for the named kinds (server, file, style, hook executable); the kind itself otherwise. */
  label: string;
  chars: number;
  tokens: number;
  /** Instruction file or memory index: the full path, where the text is changed. */
  path?: string;
  /** Tool server: the `permissions.deny` rule that switches it off (`mcp__<server>`). */
  deny?: string;
  /**
   * The tools of a tool layer, or the skills of the skill listing, heaviest first.
   * `name` is a tool name (its deny key for built-in tools) or a skill name (its
   * `skillOverrides` key); `tokens` is the item's share of the layer, by characters,
   * not rescaled to an exact sum.
   */
  items?: { name: string; tokens: number }[];
  /** Contradictions between rules that name this layer's file, from the existing check. */
  conflicts?: string[];
}

export interface Startup {
  harness: StartupHarness;
  session: string;
  /** When the first request was sent (ISO). */
  at: string | null;
  /** The session's working folder. */
  cwd: string | null;
  /** Harness version that wrote the record. */
  version: string | null;
  model: string | null;
  /** Exact input tokens of the first answer; the sum of the estimates when `estimated`. */
  total: number;
  /** No answer recorded yet: `total` and every layer are estimates, not rescaled to a real count. */
  estimated: boolean;
  /** Group order, then heaviest first. */
  layers: StartupLayer[];
  /**
   * A readable name for each tool server whose own name is an opaque id (an app
   * connector registered as a UUID), taken from the first words of its MCP instructions.
   */
  serverNames?: Record<string, string>;
}

export interface StartupRecent {
  session: string;
  at: string | null;
  total: number;
  estimated: boolean;
  cwd: string | null;
}

export interface HarnessStartupSettings {
  /** `permissions.deny` of the user settings, every rule as written. */
  deny: string[];
  /** `skillOverrides` of the user settings. */
  skillOverrides: Record<string, string>;
}

export interface HarnessStartupResponse {
  harness: StartupHarness;
  /** No layer of this harness has a documented lever: the page draws no switch. False for every harness but `claude-code`. */
  switchable: boolean;
  /** Set when this harness has no measurable request: what is missing and where it is turned on. */
  missing?: { reason: "no-session" | "no-request"; how: string };
  /** The measured session; null when no transcript carries a recorded request. */
  latest: Startup | null;
  /** The last sessions with a recorded request, newest first (at most 10). */
  recent: StartupRecent[];
  settings: HarnessStartupSettings;
  /** The settings file exists but is not a JSON object: `settings` is empty and every switch is refused (409) until it is fixed. */
  settingsInvalid: boolean;
  /** Readable names of opaque server ids, learned from every measured session (newest wins), so a server switched off keeps its name. */
  serverNames: Record<string, string>;
  /** The first harness version known to record the request, for the "missing" message. */
  recordedSince: string;
}

/** The three skill states the page offers; `on` removes the override. */
export const SKILL_STATES = ["on", "name-only", "user-invocable-only"] as const;
export type SkillState = (typeof SKILL_STATES)[number];

export type HarnessStartupSwitch = { deny: string; on: boolean } | { skill: string; state: SkillState };
