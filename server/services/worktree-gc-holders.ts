/**
 * WHO HOLDS A FOLDER: the one answer every pass that removes or moves one asks
 * (sweep, cap, foreign pass, root pass, by-hand relocation).
 *
 *  - the sessions Topics knows are at work (`busy`);
 *  - any other process of the machine working in it, and any chat that is not
 *    archived. Read once per pass (`refresh`), then asked in memory for every
 *    folder; `heldNow` reads again, only for a folder that is about to go.
 */
import { realpathSync } from "node:fs";
import { anyInsideDir, isInsideDir } from "../../scripts/lib/bundle/path-containment";
import { topicSessionKey } from "./agent-census";
import { PROCESS_INSIDE_REASON } from "./worktree-gc";
import type { ProcessRead } from "../lib/process-cwds";
import { canonicalPath } from "./worktree-root-gc";

export type ReadProcesses = () => Promise<ProcessRead>;
type OpenChat = { worktreeId: string | null; path: string | null };
type Db = { prepare(sql: string): { all(...args: unknown[]): unknown[] } };

export interface HolderSources {
  db: Db;
  platform: NodeJS.Platform;
  readProcesses: ReadProcesses;
  /** Working directories of the live terminals and sub-agents. */
  liveCwds: () => string[];
  /** A process Topics started runs in this folder. */
  scriptRunsIn: (absPath: string) => boolean;
  chatActive?: (sessionKey: string) => boolean;
  externalActiveAt?: (absPath: string) => boolean;
}

export interface FolderHolders {
  /**
   * A live terminal or sub-agent, a process Topics started, a chat bound to the
   * row that is mid-turn, or a session Topics did not start (a terminal's
   * Claude Code, Codex, jcode).
   */
  busy(absPath: string, rowId: string | null): boolean;
  /** One read of the processes and of the open chats, for the pass that starts. */
  refresh(): Promise<void>;
  /** `busy`, or somebody seen by the last read: a reason to keep the folder, or null. */
  seen(absPath: string, rowId: string | null): string | null;
  /** `seen`, or why the last read cannot say that nobody is there. */
  held(absPath: string, rowId: string | null): string | null;
  /** `held`, and when it says nobody a NEW read: the question asked right before a removal. */
  heldNow(absPath: string, rowId: string | null): Promise<string | null>;
  /**
   * For a person moving a folder by hand: a process works there, read now. An open
   * chat does not stop them, and neither does Windows, which cannot answer and
   * refuses by itself to move a folder somebody is in.
   */
  processNow(absPath: string): Promise<boolean>;
}

/** Every spelling of a folder: as stored, as git prints it, as the volume stores it (case included). */
function namesOf(absPath: string): string[] {
  const names = [absPath, canonicalPath(absPath)];
  try { names.push(realpathSync.native(absPath)); } catch { /* gone: the first two are all there is */ }
  return [...new Set(names)];
}

export function createFolderHolders(src: HolderSources): FolderHolders {
  const { db, platform } = src;
  let processes: ProcessRead = { unread: "mai letti" };
  let chats: OpenChat[] | null = null;

  const readChats = (): OpenChat[] | null => {
    try {
      const open = db.prepare(
        "SELECT worktree_id AS worktreeId, project_path AS path FROM topics WHERE archived = 0 AND (worktree_id IS NOT NULL OR project_path IS NOT NULL)",
      ).all() as OpenChat[];
      return open.map((c) => ({ ...c, path: c.path && canonicalPath(c.path) }));
    } catch { return null; }
  };
  const refresh = async (): Promise<void> => {
    processes = await src.readProcesses().catch((err: Error) => ({ unread: err.message }));
    chats = readChats();
  };
  /** A chat topic bound to this row is mid-turn, or spoke in the last minutes. */
  const chatOnRow = (rowId: string): boolean => {
    if (!src.chatActive) return false;
    try {
      const bound = db.prepare("SELECT id FROM topics WHERE worktree_id = ?").all(rowId) as { id: string }[];
      return bound.some((t) => src.chatActive!(topicSessionKey(t.id)));
    } catch { return false; }
  };
  const busy = (absPath: string, rowId: string | null): boolean => {
    const cwds = src.liveCwds();
    return anyInsideDir(cwds, absPath, platform) || anyInsideDir(cwds, canonicalPath(absPath), platform)
      || src.scriptRunsIn(absPath)
      || (rowId !== null && chatOnRow(rowId))
      || (src.externalActiveAt?.(absPath) ?? false);
  };
  const processIn = (names: string[]) => "unread" in processes ? undefined : processes.find((p) => names.some((n) => isInsideDir(p.cwd, n, platform)));
  const seen = (absPath: string, rowId: string | null): string | null => {
    if (busy(absPath, rowId)) return "sessione viva nella cartella";
    const names = namesOf(absPath);
    const inside = (p: string) => names.some((n) => isInsideDir(p, n, platform));
    const proc = processIn(names);
    if (proc) return `${PROCESS_INSIDE_REASON}${proc.command || "senza nome"}`;
    if (chats?.some((c) => (rowId !== null && c.worktreeId === rowId) || (c.path !== null && inside(c.path)))) return "chat non archiviata sulla cartella";
    return null;
  };
  const held = (absPath: string, rowId: string | null): string | null =>
    seen(absPath, rowId)
    ?? ("unread" in processes ? `processi non leggibili (${processes.unread}): nel dubbio resta` : chats === null ? "chat non leggibili: nel dubbio resta" : null);
  return {
    busy, refresh, seen, held,
    processNow: async (absPath) => {
      await refresh();
      return "unread" in processes ? platform !== "win32" : processIn(namesOf(absPath)) !== undefined;
    },
    heldNow: async (absPath, rowId) => {
      const known = held(absPath, rowId);
      if (known) return known;
      await refresh();
      return held(absPath, rowId);
    },
  };
}
