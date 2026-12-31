/**
 * The quality gate on a delivery written by a free model.
 *
 * The bar (tests and CI) has already spoken when this runs. On green, a PAID
 * model reads the diff: whoever verifies is not whoever wrote. Two rejections
 * and the card's model goes back to Auto, which the free rule then keeps paid,
 * with the reason left in the thread.
 */
import type { CheckRun } from "./review-checks";
import { countFreeGateRejections, freeGateOutcome, isFreeTaskModel } from "../../shared/free-models";
import { newestClaudeId } from "../providers/native/model-catalog";
import { cachedClaudeModels } from "../../scripts/lib/auth/claude-models";

export interface FreeGateVerdict { approve: boolean; reason: string }

/** Reads a diff with a paid model. Null = no paid model answered. */
export type FreeGateVerifier = (input: { taskId: string; cwd: string; title: string; description: string | null }) => Promise<FreeGateVerdict | null>;

export interface FreeGateDeps {
  verify: FreeGateVerifier;
  addComment: (content: string) => void;
  setModel: (model: string | null) => void;
}

/** Returns whether the delivery may go on to review, plus the reason when not. */
export async function runFreeGate(
  input: {
    task: { id: string; text: string; description: string | null; model?: string | null };
    comments: ReadonlyArray<{ content?: string | null }>;
    checksOk: boolean;
    cwd: string;
  },
  deps: FreeGateDeps,
): Promise<{ pass: boolean; reason?: string; applies: boolean }> {
  if (!isFreeTaskModel(input.task.model)) return { pass: input.checksOk, applies: false };
  if (!input.checksOk) return { pass: false, applies: true };
  let verdict: FreeGateVerdict | null = null;
  try {
    verdict = await deps.verify({ taskId: input.task.id, cwd: input.cwd, title: input.task.text, description: input.task.description });
  } catch {
    verdict = null;
  }
  const outcome = freeGateOutcome({ checksOk: true, verifier: verdict, priorRejections: countFreeGateRejections(input.comments) });
  for (const content of outcome.comments) {
    try { deps.addComment(content); } catch { /* the verdict counts more than its note */ }
  }
  if (outcome.fallbackModel !== undefined) deps.setModel(outcome.fallbackModel);
  return { pass: outcome.pass, reason: outcome.pass ? undefined : outcome.comments[0], applies: true };
}

/** The prompt the paid verifier reads. Kept here so the test sees the contract. */
export function freeGatePrompt(title: string, description: string | null, diff: string): string {
  return [
    "You are a strict code reviewer. A FREE model wrote the diff below for this card. Your job is to REFUTE it, not to agree.",
    "Reject if it does not do what the card asks, breaks behaviour, fakes tests, leaves placeholders, or touches files the card does not need.",
    'Answer with ONE line of JSON and nothing else: {"approve": true|false, "reason": "<one sentence in Italian>"}',
    "",
    `CARD: ${title}`,
    description ? `DETAILS: ${description.slice(0, 4000)}` : "",
    "",
    "DIFF:",
    diff.slice(0, 60_000),
  ].join("\n");
}

/** Reads the verifier's one line; anything unreadable is null, and null rejects. */
export function parseFreeGateAnswer(text: string): FreeGateVerdict | null {
  const match = text.match(/\{[^{}]*"approve"[^{}]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as { approve?: unknown; reason?: unknown };
    if (typeof parsed.approve !== "boolean") return null;
    return { approve: parsed.approve, reason: typeof parsed.reason === "string" ? parsed.reason : "" };
  } catch {
    return null;
  }
}

/**
 * The paid runtimes the verifier tries, cheapest capable reader first. Never jcode: that is the writer.
 * The newest Sonnet each runtime runs, read at call time: the CLI's own catalog for Claude Code (an id
 * only the API knows would be refused there), the engine's for `topics`; `CLAUDE_NEWEST` as the floor.
 */
function billedVerifiers(): ReadonlyArray<{ provider: string; model?: string }> {
  return [
    { provider: "claude-code", model: newestClaudeId("sonnet", cachedClaudeModels() ?? []) },
    { provider: "topics", model: newestClaudeId("sonnet") },
    { provider: "codex" },
  ];
}

/** How long one runtime may take to read the diff: the delivery waits for this answer, and the next runtime is tried after it. */
const VERIFIER_TIMEOUT_MS = 120_000;

/** The production verifier: the card's diff against main, read by the first paid runtime that answers. */
export function createBilledFreeGateVerifier(deps: {
  getProvider: (name: string) => { connected: boolean; complete: (m: Array<{ role: "user"; content: string }>, o: { model?: string; purpose: "goal-judge"; timeoutMs: number }) => Promise<{ content?: string | null }> } | undefined;
  isHeld: (provider: string) => boolean;
  diff: (cwd: string) => Promise<string>;
  log?: (message: string) => void;
}): FreeGateVerifier {
  return async ({ cwd, title, description }) => {
    const diff = await deps.diff(cwd);
    if (!diff.trim()) return { approve: false, reason: "il diff è vuoto: non c'è lavoro da verificare" };
    const prompt = freeGatePrompt(title, description, diff);
    for (const candidate of billedVerifiers()) {
      if (deps.isHeld(candidate.provider)) continue;
      const provider = deps.getProvider(candidate.provider);
      if (!provider?.connected) continue;
      try {
        const answer = await provider.complete([{ role: "user", content: prompt }], { model: candidate.model, purpose: "goal-judge", timeoutMs: VERIFIER_TIMEOUT_MS });
        const verdict = parseFreeGateAnswer(answer.content ?? "");
        if (verdict) return verdict;
      } catch (err) {
        deps.log?.(`free gate: ${candidate.provider} did not answer (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    return null;
  };
}

/** The delivery round's side of the gate: a no-op unless the card ran on a free model.
 *  The verdict becomes one more check row, so a rejection reads red wherever the bar is read. */
export async function gateFreeDelivery(args: {
  svc: {
    get: (taskId: string, opts?: { projectId?: string }) => { task: { id: string; text: string; description: string | null; model?: string | null }; comments: Array<{ content?: string | null }> } | null;
    addComment: (input: { taskId: string; author: string; kind: "comment"; content: string }) => unknown;
    update: (input: { taskId: string; actor: "agent"; by: string; patch: { model: string | null }; projectId?: string }) => unknown;
  };
  taskId: string;
  projectId?: string;
  cwd: string;
  runs: CheckRun[];
  verify: FreeGateVerifier;
}): Promise<boolean> {
  const { svc, taskId, projectId } = args;
  const current = svc.get(taskId, { projectId });
  if (!current || !isFreeTaskModel(current.task.model)) return true;
  const t0 = Date.now();
  const gate = await runFreeGate(
    { task: current.task, comments: current.comments, checksOk: true, cwd: args.cwd },
    {
      verify: args.verify,
      addComment: (content) => { svc.addComment({ taskId, author: "system", kind: "comment", content }); },
      setModel: (model) => { svc.update({ taskId, actor: "agent", by: "system", patch: { model }, projectId }); },
    },
  );
  args.runs.push({ name: "paid verifier", cmd: "free-gate", ok: gate.pass, code: gate.pass ? 0 : 1, ms: Date.now() - t0, timedOut: false, tail: gate.reason ?? "" });
  return gate.pass;
}
