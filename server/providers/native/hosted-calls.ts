/**
 * The calls to the model that are no turn of a chat, in the turn host like
 * every turn: `complete()` (titles, judges, plans, digests, and the answers to
 * an edited message or on the path without streaming) and the ping that keeps
 * a session's prompt cache warm.
 *
 * They have no tools and are never continued. Their key belongs to no topic:
 * the chat's own turn may be alive under the chat's key, and after a restart
 * the boot ends a host turn that has no topic. A host is shared by several
 * turns, so a call rarely starts a process of its own.
 */

import { randomUUID } from "node:crypto";
import { providerHold } from "../../lib/provider-hold";
import { topicsHome } from "../../../scripts/lib/state/daemon-state";
import { topicsAppBaseUrl } from "../claude-code";
import type { ProviderDoneMessage, SideCallPurpose, StreamHandler } from "../types";
import type { TurnEndInfo } from "../stop-reason";
import { CODING_TOOLS } from "./tools";
import { topicsToolNames } from "./topics-tools";
import type { AgentMessage, RoundRequestOptions } from "./agent-loop";
import { detachedTurnEnd, runDetachedTurn, type DetachedTurnResult } from "./detached-turn";
import type { TurnSpec } from "./turn-spec";
import type { RoundUsage } from "./turn-journal";

interface HostedAnswer {
  text: string;
  usage: RoundUsage;
  turnEnd: TurnEndInfo;
}

const noUsage = (): RoundUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });

/** A deadline spent while the API kept refusing says so: "timed out" sends whoever reads it to the network. */
function outOfTime(timeout: unknown, refused: string | undefined): unknown {
  const why = /429|rate_limit|credit/i.test(refused ?? "") ? "the plan's limit is reached" : /529|overloaded/.test(refused ?? "") ? "the API is overloaded" : null;
  return why ? Object.assign(new Error(`${why} (${refused}): no answer in the time given`), { name: "TimeoutError" }) : timeout;
}

/** One call to its end. A deadline also covers the start: a host that never answers must not hold a caller past it. */
async function call(
  spec: Pick<TurnSpec, "sessionKey" | "model" | "history" | "workspace"> & Partial<TurnSpec>,
  heard: Partial<StreamHandler>,
  signal: AbortSignal | undefined,
  onUsage: (u: RoundUsage) => void,
): Promise<{ result: DetachedTurnResult; turnEnd: TurnEndInfo }> {
  let refused: string | undefined;
  const running = runDetachedTurn(
    { v: 1, tools: [], mcpTools: [], server: { baseUrl: topicsAppBaseUrl(), topicsHome: topicsHome() }, hold: providerHold(), ...spec },
    {
      onToolStart: () => {}, onToolResult: () => {}, onDone: () => {}, onError: () => {}, ...heard,
      onRefused: (reason) => { refused = reason; },
      onRetry: (info) => { refused = info.reason; },
      onTextDelta: (...text) => { refused = undefined; heard.onTextDelta?.(...text); },
    },
    { signal, onUsage },
  );
  running.catch(() => { /* read below, or late after the deadline */ });
  let late: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    late = () => reject(outOfTime(signal!.reason, refused));
    if (signal?.aborted) late();
    else signal?.addEventListener("abort", late, { once: true });
  });
  try {
    const result = await (signal ? Promise.race([running, deadline]) : running);
    return { result, turnEnd: detachedTurnEnd(result) };
  } finally {
    if (late) signal?.removeEventListener("abort", late);
  }
}

/**
 * Rejects with the reason when there is no answer: the host did not start, the
 * provider refused, the process died halfway, the time ran out, the model
 * wrote nothing. Whoever asked reads the text only after this returns, so a
 * failure is never taken for an empty title, verdict or message.
 */
export async function runHostedCompletion(
  ask: { purpose?: SideCallPurpose; history: AgentMessage[]; model: string; effort?: string; workspace: string; signal?: AbortSignal },
  onRound: (u: RoundUsage) => void,
): Promise<HostedAnswer> {
  const usage = noUsage();
  const said = { streamed: "", final: "" };
  const { result, turnEnd } = await call(
    {
      sessionKey: `${ask.purpose ?? "completion"}:${randomUUID()}`,
      model: ask.model,
      effort: ask.effort,
      history: ask.history,
      cacheMode: "oneShot",
      workspace: ask.workspace,
    },
    {
      onTextDelta: (d) => { said.streamed += d; },
      onDone: (m?: ProviderDoneMessage) => { if (typeof m?.result === "string") said.final = m.result; },
    },
    ask.signal,
    (u) => {
      for (const k of Object.keys(usage) as Array<keyof RoundUsage>) usage[k] += u[k] ?? 0;
      onRound(u);
    },
  );
  if (result.terminal?.e !== "done" || turnEnd.end === "error") {
    throw new Error(turnEnd.detail ?? `the answer was interrupted before its end (${turnEnd.end})`);
  }
  const text = said.final || said.streamed;
  if (!text.trim()) throw new Error(`the model wrote no answer (${turnEnd.end}${turnEnd.detail ? `: ${turnEnd.detail}` : ""})`);
  return { text, usage, turnEnd };
}

/** The keep-alive of a session's prompt cache: the request `pingPromptCache` sends, from the host. Rejects with the reason. */
export async function pingFromHost(opts: RoundRequestOptions, workspace?: string | null): Promise<RoundUsage> {
  let read = noUsage();
  const { result, turnEnd } = await call(
    {
      sessionKey: `keep-alive:${randomUUID()}`,
      model: opts.model,
      effort: opts.effort,
      system: opts.system,
      history: opts.history,
      keepAlive: true,
      tools: opts.tools?.() ?? CODING_TOOLS,
      topicsTools: topicsToolNames(),
      workspace: workspace ?? "",
    },
    {},
    undefined,
    (u) => { read = u; },
  );
  if (result.terminal?.e !== "done") throw new Error(turnEnd.detail ?? "the keep-alive did not end");
  return read;
}
