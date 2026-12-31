/**
 * Runs the successor follow (`model-follow.ts`, MSEL-14) on the live server:
 * two minutes after boot, once the providers have answered their first
 * snapshot, then every six hours, as the live model list is refreshed. Never
 * blocking: a failed check is one log line and the next one tries again.
 *
 * Only the primary writes: the boot starts this through `whenResumeAllowed`
 * (never on a quiet copy, on a secondary only once it holds the lease), and
 * every check asks `serverResumeRefusal` again, because a lease can be lost.
 */
import type { Database } from "bun:sqlite";
import type { Topic } from "../types";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { runModelFollow, type FollowResult } from "./model-follow";
import { serverResumeRefusal } from "../lib/resume-gate";
import { liveModels } from "../providers/native/model-catalog";
import { probeModel } from "../providers/native/agent-loop";
import { discoverClaudeModels } from "../../scripts/lib/auth/claude-models";
import { resolveCliPath } from "../providers/claude/cli-launch";
import { readCodexUpgrades } from "../providers/codex/models";
import { getProvider } from "../providers";
import { getSnapshotManager } from "../providers/snapshot-manager";

const FIRST_CHECK_DELAY_MS = 2 * 60_000;
const CHECK_EVERY_MS = 6 * 60 * 60_000;

export interface ModelFollowWiring {
  db: Database;
  inFlightSessionKeys: () => Iterable<string>;
  getTopicById: (id: string) => Topic | null;
  broadcastToAll: (message: OutboundMessage) => void;
  /** Re-reads a card and tells every window (`taskDispatcher.emitTask`). */
  announceTask: (id: string) => void;
  /** Re-reads a board's settings and tells every window (`board:settings`). */
  announceBoard: (projectId: string) => void;
}

/** Drops an idle pooled process so the next turn starts on the new model (a no-op when none is loaded). */
function refreshModel(provider: string | null, sessionKey: string): void {
  try { getProvider(provider ?? undefined).refreshSessionConfig?.(sessionKey, ["model"]); } catch { /* the next natural respawn applies it */ }
}

/**
 * What open clients must hear about the rows that moved: the same frames a
 * person's edit sends. An archived chat gets no frame (twelve thousand of them
 * can move at once and no window shows them); only its pooled process, if one
 * is idle in memory (a channel chat answers while archived), is dropped so
 * the next turn runs the new model. Nothing is started or resumed.
 */
export function announce(w: ModelFollowWiring, result: FollowResult, refresh = refreshModel): void {
  const tables = new Set<string>();
  for (const { ref, chat } of result.applied) {
    const [table, key] = ref.split(":") as [string, string];
    tables.add(table);
    try {
      if (table === "topics") {
        if (chat?.archived) { refresh(chat.provider, chat.sessionKey); continue; }
        const topic = w.getTopicById(key);
        if (!topic) continue;
        w.broadcastToAll({ type: "topic:updated", topic });
        refresh(topic.provider ?? null, topic.sessionKey);
      } else if (table === "tasks") w.announceTask(key);
      else if (table === "board_settings") w.announceBoard(key);
    } catch (err) {
      console.warn(`[model-follow] could not announce ${ref}:`, err instanceof Error ? err.message : err);
    }
  }
  // The default model of each engine is part of its snapshot: the composers redraw it.
  if (tables.has("app_settings")) for (const name of ["claude-code", "topics", "claude", "codex"]) getSnapshotManager().invalidate(name);
}

async function check(w: ModelFollowWiring): Promise<void> {
  if (serverResumeRefusal() !== null) return;
  try {
    const result = await runModelFollow({
      db: w.db,
      now: Date.now,
      liveRows: liveModels,
      cliModels: (liveIds) => discoverClaudeModels(resolveCliPath(), liveIds),
      codexModels: readCodexUpgrades,
      inFlightSessionKeys: w.inFlightSessionKeys,
      probe: probeModel,
    });
    if (result.applied.length > 0) announce(w, result);
  } catch (err) {
    console.warn("[model-follow] check skipped:", err instanceof Error ? err.message : err);
  }
}

export function startModelFollow(w: ModelFollowWiring): void {
  setTimeout(() => {
    void check(w);
    setInterval(() => void check(w), CHECK_EVERY_MS).unref?.();
  }, FIRST_CHECK_DELAY_MS).unref?.();
}
