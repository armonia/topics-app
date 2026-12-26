/**
 * What a chat may do on its own, read once for the two doors a shell command
 * goes through: the permission request (`routes/permission.ts`) and the start
 * of a `run_command` (`routes/processes.ts`), which every engine reaches, also
 * the ones that never ask for a permission.
 */
import type { AppContext } from "../types";
import { PRODUCTION_CHECKOUT_ROOT } from "./live-checkout-branch-guard";
import { effectivePolicyForTopic } from "./permission-policy";
import { RUN_COMMAND_TOOL, fixedRefusal } from "./permission-reviewer";
import { sessionIsFree } from "./session-free-mode";

type PolicyContext = Pick<AppContext, "db" | "getTopicBySessionKey">;

export function sessionPolicy(ctx: PolicyContext, sessionKey: string) {
  const row = (() => {
    try {
      return ctx.db.prepare("SELECT permission_policy, project_path FROM topics WHERE session_key = ? LIMIT 1")
        .get(sessionKey) as { permission_policy: string | null; project_path: string | null } | null;
    } catch { return null; }
  })();
  const topic = ctx.getTopicBySessionKey(sessionKey);
  const policy = row ? effectivePolicyForTopic(ctx.db as never, { ...row, permission_policy: topic?.permissionPolicy ?? row.permission_policy }) : null;
  return {
    row,
    topic,
    reviewing: policy === "review",
    /** «Always ask»: a shell waits for the person or for a consent they saved. */
    asks: policy === "ask",
    // The effective policy decides, not a leftover legacy level: a card that follows an
    // «auto-apply» default must not be freed by an old `yolo` still stored on its row.
    free: policy ? policy === "yolo" : sessionIsFree(topic?.autonomyLevel),
  };
}

/** The `run_command` calls the reviewer let through and that have not started yet. */
const reviewedCommands = new Set<string>();
const MAX_REVIEWED_COMMANDS = 500;
const commandKey = (sessionKey: string, command: string, cwd: string): string => JSON.stringify([sessionKey, command.trim(), cwd]);

export function rememberReviewedCommand(sessionKey: string, command: string, cwd: string): void {
  if (reviewedCommands.size >= MAX_REVIEWED_COMMANDS) reviewedCommands.delete(reviewedCommands.values().next().value as string);
  reviewedCommands.add(commandKey(sessionKey, command, cwd));
}

/**
 * Why a `run_command` may not start, or null. Only the fixed rules: where a model judges, it did so on the
 * permission request, and is not asked twice. A leased push needs that judgement to have happened: an engine
 * that never asks (Codex, the native one) gets the refusal.
 */
export function commandStartRefusal(ctx: PolicyContext, run: { sessionKey: string; command: string; cwd: string; productionRoot?: string }): string | null {
  const { reviewing, free } = sessionPolicy(ctx, run.sessionKey);
  const reviewed = reviewedCommands.delete(commandKey(run.sessionKey, run.command, run.cwd));
  const refusal = fixedRefusal(
    { toolName: RUN_COMMAND_TOOL, input: { command: run.command }, cwd: run.cwd, scope: { productionRoot: run.productionRoot ?? PRODUCTION_CHECKOUT_ROOT } },
    { free: !reviewing && free, reviewed: reviewing && reviewed },
  );
  return refusal && fixedRefusalNotice(RUN_COMMAND_TOOL, refusal);
}

/** The words the agent reads, the same at both doors. */
export const fixedRefusalNotice = (toolName: string, refusal: string): string => `permission for ${toolName} refused by a fixed rule: ${refusal}`;
