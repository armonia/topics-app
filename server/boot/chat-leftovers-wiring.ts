/** The live half of `lib/chat-leftover-previews.ts`: its sources in the running server, every ten minutes. */
import { join } from "node:path";
import type { AppContext } from "../types";
import { LEFTOVER_IDLE_MS, sweepLeftoverPreviews, type LeftoverState } from "../lib/chat-leftover-previews";
import { detachedSessionPids, getFleetUsage, lastFleetTable, procCwd } from "../../scripts/lib/usage/fleet-usage";
import { readTcpTable } from "../lib/tcp-watch";
import { captureWithDeadline } from "../lib/bounded-capture";
import { killProcessTree } from "../lib/process-tree";
import { readJsonStateFile } from "../lib/state-file";
import { writeFileAtomic } from "../../scripts/lib/state/atomic-write";
import { resolveStateDir } from "../../scripts/lib/state/data-dir";
import { listRunningScriptPids } from "../routes/processes-snapshot";
import { previewPortRange } from "../services/preview-manager";

const SWEEP_EVERY_MS = 10 * 60_000;

/** Pids launchd runs as services (macOS): declared, never ours to close. */
async function launchdPids(): Promise<number[]> {
  if (process.platform !== "darwin") return [];
  const out = await captureWithDeadline(["/bin/launchctl", "list"], 5_000);
  // Not knowing which are services is not knowing that none is: the sweep is skipped.
  if (out === null || out.exitCode !== 0) throw new Error("launchctl list did not answer");
  return out.text.split("\n").map((l) => Number(l.split("\t")[0])).filter((n) => n > 0);
}

export function startChatLeftoverSweep(ctx: AppContext, turnOpen: (sessionKey: string) => boolean): void {
  const statePath = () => join(resolveStateDir(process.cwd()), ".state", "chat-leftover-previews.json");
  const run = async (): Promise<void> => {
    await getFleetUsage();
    await sweepLeftoverPreviews({
      now: () => Date.now(),
      detached: detachedSessionPids,
      rows: () => lastFleetTable()?.rows ?? [],
      tcp: async () => {
        const table = await readTcpTable();
        if (!table) return null;
        // The preview pool belongs to the preview manager, which closes its own.
        const [low, high] = previewPortRange();
        return { ...table, listeners: table.listeners.filter((l) => l.pid !== process.pid && (l.port < low || l.port > high)) };
      },
      chatStill: (sessionKey) => {
        if (turnOpen(sessionKey) || !ctx.getTopicBySessionKey(sessionKey)) return false;
        const last = ctx.db.query("SELECT MAX(timestamp) AS ts FROM messages WHERE session_key = ?").get(sessionKey) as { ts: string | null } | null;
        return !!last?.ts && Date.now() - Date.parse(last.ts) >= LEFTOVER_IDLE_MS;
      },
      protectedPids: async () => new Set([process.pid, process.ppid, ...listRunningScriptPids(), ...(await launchdPids())]),
      cwdOf: procCwd,
      kill: (pid) => killProcessTree(pid),
      say: (sessionKey, text) => {
        const topic = ctx.getTopicBySessionKey(sessionKey);
        if (!topic) return;
        const stored = ctx.appendLocalMessage(sessionKey, "assistant", text);
        ctx.broadcastToAll({ type: "message", sessionKey, message: { id: stored.id, role: "assistant", content: text, timestamp: stored.timestamp } });
        ctx.broadcastToAll({ type: "message:new", topicId: topic.id, sessionKey, role: "assistant", messageId: stored.id, content: text, preview: text.slice(0, 100) });
      },
      load: () => (readJsonStateFile(statePath(), "chat-leftover-previews") as LeftoverState | null) ?? {},
      save: (state) => writeFileAtomic(statePath(), JSON.stringify(state)),
      log: (msg) => console.log(`[leftover-previews] ${msg}`),
    });
  };
  setInterval(() => { void run().catch((err) => console.warn("[leftover-previews] sweep failed:", err)); }, SWEEP_EVERY_MS).unref?.();
}
