/**
 * The spec of one detached native turn: the first stdin line the turn host
 * (`native/turn-host`, the Rust binary) reads. The server composes it in
 * `provider.ts` and `detached-turn.ts` hands it to the broker.
 */

import type { AgentMessage } from "./agent-loop";
import type { Calibration } from "./context-window";
import type { ToolSpec } from "./tools";
import type { TopicsToolContext } from "./topics-tools";
import type { ProviderHold } from "../../lib/provider-hold";
import type { AutonomyLevel } from "../../../shared/types";
import type { DelegationState } from "../../lib/delegation-policy";

export interface TurnSpec {
  v: number;
  sessionKey: string;
  model: string;
  effort?: string | null;
  maxTokens?: number;
  system?: string;
  reminder?: string;
  history: AgentMessage[];
  calibration?: Calibration;
  /** The agent's compaction ceiling in tokens (`agent-engine.json`); absent = the window's own. */
  compactAtTokens?: number | null;
  /** The session's delegation counter; absent = this chat gets no nudge (`lib/delegation-policy.ts`). */
  delegation?: DelegationState;
  /** Every tool but the MCP fleet's, as the server composed them. */
  tools: ToolSpec[];
  /** The MCP fleet's tools at spawn; refreshed by every MCP call's answer. */
  mcpTools: ToolSpec[];
  /** A sub-agent's profile (`subagent-tool-policy.ts`), serialized. */
  policy?: { allowed: string[] | null; noDelegation: boolean } | null;
  autonomy?: AutonomyLevel;
  workspace: string;
  topics?: TopicsToolContext | null;
  /**
   * Every Topics tool name (`topicsToolNames`), next to `topics`. The host has
   * no table of its own: it sends exactly these names to
   * `/api/topics-tools/call`.
   */
  topicsTools?: string[];
  /** Where `/api/mcp/call` lives and how to authenticate to it. */
  server: { baseUrl: string; topicsHome?: string };
  /** The server's provider hold at spawn: the host lifts it on a round that goes through. */
  hold?: ProviderHold | null;
}
