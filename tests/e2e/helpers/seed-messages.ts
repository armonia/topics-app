import type { APIRequestContext } from "@playwright/test";
import { E2E_BASE } from "./test-server";

const BASE = E2E_BASE;

export interface SeedToolCall {
  id: string;
  name: string;
  args: Record<string, any>;
  status?: "pending" | "running" | "success" | "error" | "waiting_for_input" | "awaiting_permission";
  /** Typed detail, persisted verbatim: a row as the provider stored it. */
  detail?: Record<string, unknown>;
  result?: string;
  error?: string;
  /** Persisted verbatim by the seed endpoint. With status "waiting_for_input"
   *  this drives the clickable <ToolInputForm> panel on load (AskUserQuestion /
   *  the mcp__topics__ask_user_question bridge tool). */
  userInputSchema?: unknown;
  /** Con status "awaiting_permission": cosa la CLI chiede di poter fare, cioè
   *  quello che <ToolPermissionRow> disegna. Un permesso NON è una domanda —
   *  vedi la nota in shared/types.ts. */
  permissionRequest?: unknown;
  permissionOutcome?: unknown;
  /** A question whose asking process is gone: its answer goes out as the next message. */
  askerGone?: boolean;
  /** An answer on its way to the model as a message (`queued`), or delivered (`sent`). */
  answerRelay?: "queued" | "sent";
  /** The answer the person gave, persisted verbatim. */
  userResponse?: unknown;
  contentOffset?: number;
  /** Real-usage window bounds (epoch ms) — drive duration rendering. */
  startedAt?: number;
  endedAt?: number;
  /** Per-action attribution: cost in cents and tokens of the model call that
   *  decided this tool. Drive the per-row cost readout. */
  costCents?: number;
  tokens?: number;
}

export interface SeedMessageOpts {
  sessionKey: string;
  role: "user" | "assistant";
  content: string;
  toolCalls?: SeedToolCall[];
  /** La cronologia del messaggio. Quando c'è, il client rende QUESTA e non
   *  `content` — è la divergenza in cui vivono i difetti di resa degli errori,
   *  e senza poterla seminare non erano riproducibili. */
  blocks?: Array<Record<string, unknown>>;
  media?: string[];
  thinking?: string;
  id?: string;
  /** Position in the thread; defaults to the time of the seed. */
  sortOrder?: number;
  /** Store the big tool outputs of `blocks` apart, in `message_tool_outputs`,
   *  the way an old closed row is on disk (the backfill's split). */
  splitToolOutputs?: boolean;
  /** Parent message id. Omit → the seed endpoint defaults it to the session's
   *  LAST message (keeps linear threads linked). Pass `null` EXPLICITLY to force
   *  a real root (parent_id NULL) — needed to seed sibling-root edit branches;
   *  omitting it would instead chain the message onto the previous one. */
  parentId?: string | null;
  /** Branch index for sibling messages under the same parent (default 0). */
  branchIndex?: number;
  timestamp?: string;
  // Slice 7 — per-message footer metadata. All optional; null/missing means
  // the row renders no footer.
  latencyMs?: number;
  /** Model id stored on the row, read by the turn head. */
  model?: string;
  usagePromptTokens?: number;
  usageCompletionTokens?: number;
  costCents?: number;
  /** Scorporo della cache. Assente ≠ 0: assente = "non riportato dal provider". */
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheCreation1hTokens?: number;
}

/** Seed a message directly into the test server's database */
export async function seedMessage(
  request: APIRequestContext,
  opts: SeedMessageOpts
): Promise<{ id: string }> {
  const res = await request.post(`${BASE}/api/test/seed-message`, {
    data: opts,
    ignoreHTTPSErrors: true,
  });
  if (!res.ok()) {
    const text = await res.text();
    throw new Error(`Failed to seed message: ${res.status()} ${text}`);
  }
  return res.json() as Promise<{ id: string }>;
}
