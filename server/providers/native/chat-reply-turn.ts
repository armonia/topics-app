/**
 * A chat answer asked through `complete()`: an edited or regenerated message
 * (`routes/edit.ts`) and the path without streaming (`routes/chat-fallback.ts`).
 * It is a person's chat, so it runs in the turn host like every other turn. It
 * has no tools and is never continued.
 *
 * Its key belongs to no topic: the chat's own turn may be alive under the
 * chat's key, and after a restart the boot ends a host turn that has no topic.
 */

import { randomUUID } from "node:crypto";
import { providerHold } from "../../lib/provider-hold";
import { topicsHome } from "../../services/daemon-state";
import { topicsAppBaseUrl } from "../claude-code";
import type { ProviderDoneMessage } from "../types";
import type { TurnEndInfo } from "../stop-reason";
import type { AgentMessage } from "./agent-loop";
import { detachedTurnEnd, runDetachedTurn } from "./detached-turn";
import type { RoundUsage } from "./turn-journal";

export interface ChatReply {
  text: string;
  usage: RoundUsage;
  turnEnd: TurnEndInfo;
}

/** Rejects when the host does not start: the route answers with that error, never with an empty message. */
export async function runChatReply(
  ask: { history: AgentMessage[]; model: string; effort?: string; workspace: string; signal?: AbortSignal },
  onRound: (u: RoundUsage) => void,
): Promise<ChatReply> {
  const usage: RoundUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
  const said = { streamed: "", final: "" };
  const r = await runDetachedTurn(
    {
      v: 1,
      sessionKey: `chat-reply:${randomUUID()}`,
      model: ask.model,
      effort: ask.effort,
      history: ask.history,
      cacheMode: "oneShot",
      tools: [],
      mcpTools: [],
      workspace: ask.workspace,
      server: { baseUrl: topicsAppBaseUrl(), topicsHome: topicsHome() },
      hold: providerHold(),
    },
    {
      onTextDelta: (d) => { said.streamed += d; },
      onToolStart: () => {},
      onToolResult: () => {},
      onDone: (m?: ProviderDoneMessage) => { if (typeof m?.result === "string") said.final = m.result; },
      onError: () => {},
    },
    {
      signal: ask.signal,
      onUsage: (u) => {
        for (const k of Object.keys(usage) as Array<keyof RoundUsage>) usage[k] += u[k] ?? 0;
        onRound(u);
      },
    },
  );
  return { text: said.final || said.streamed, usage, turnEnd: detachedTurnEnd(r) };
}
