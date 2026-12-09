/**
 * WHOSE WEEK A TURN SPENDS: the project a turn is charged to for the hub's
 * weekly budget (USAGE-33).
 *
 * The folder a turn runs in is not the project it works for. Jarvis's agent
 * home (`~/.topics/agents/jarvis`) hosts its own chats AND the sub-agents it
 * launches for other projects: a child asked to work in a folder that is not a
 * Topics project falls back to the agent home. Matching by folder charged all
 * of that to Jarvis (06/12: 41% of the week, of which most was other projects).
 *
 * The rule, first answer wins, walking up the parent chain:
 *  1. a board card's session (or its child): the card's board folder;
 *  2. a sub-agent asked to work in a real folder: that folder;
 *  3. a topic outside an agent home: its own folder;
 *  4. otherwise the parent that launched it, and so on.
 * Nothing found: the caller's folder (the old rule). Never throws.
 */
import type { Database } from "bun:sqlite";
import { delimiter } from "node:path";
import { boardTaskForSession } from "../services/agent-census";

/** An agent's home: the folder a turn lands in when nobody said where to work. */
export const isAgentHome = (folder: string | null | undefined): boolean => !!folder && /[\\/]\.topics[\\/]agents[\\/]/.test(`${folder}/`);

const MAX_DEPTH = 8;

/** `~/Projects` or the home itself name no project: the walk goes on to whoever launched. */
const CONTAINER = /^\/(Users|home)\/[^/]+(\/Projects)?\/?$/;

const realFolder = (f: string | null | undefined): string | null => (f && !isAgentHome(f) && !CONTAINER.test(f) ? f : null);

function one<T>(db: Database, sql: string, arg: string): T | null {
  try { return (db.query(sql).get(arg) as T | null) ?? null; } catch { return null; }
}

/** The folder of the board the card of `sessionKey` sits on, null when it is not a card's. */
function cardBoardFolder(db: Database, sessionKey: string): string | null {
  let card: ReturnType<typeof boardTaskForSession> = null;
  try { card = boardTaskForSession(db, sessionKey); } catch { return null; }
  if (!card) return null;
  return one<{ path: string | null }>(db, "SELECT path FROM projects WHERE id = ?", card.projectId)?.path ?? null;
}

/** The folder whose hub budget `sessionKey`'s turns spend; `fallback` when nothing better is known. */
export function budgetFolderForSession(db: Database, sessionKey: string | null | undefined, fallback: string | null = null): string | null {
  let key = sessionKey ?? null;
  const seen = new Set<string>();
  for (let depth = 0; key && depth < MAX_DEPTH && !seen.has(key); depth++) {
    seen.add(key);
    const board = cardBoardFolder(db, key);
    if (board) return board;
    const sub = one<{ cwd: string | null; parent_session_key: string | null }>(
      db, "SELECT cwd, parent_session_key FROM subagents WHERE session_key = ?1 OR id = ?1", key,
    );
    if (sub) {
      const asked = realFolder(sub.cwd);
      if (asked) return asked;
      key = sub.parent_session_key;
      continue;
    }
    const own = realFolder(one<{ project_path: string | null }>(db, "SELECT project_path FROM topics WHERE session_key = ?", key)?.project_path);
    if (own) return own;
    key = one<{ parent_session_key: string | null }>(db, "SELECT parent_session_key FROM terminal_sessions WHERE id = ?", key)?.parent_session_key ?? null;
  }
  return fallback;
}

/**
 * A board coordinator (a master, the sentinel, a chat in an agent home or in a
 * folder the installation names) works for no project of its own: it launches
 * and feeds work for many. Its spawn or message spends the week of the project
 * the work is aimed at, so one project past its cap stops only the work on that
 * project, never the coordinator on the others (card 4f7fd471).
 *
 * Which extra folders are coordinators varies per installation:
 * `TOPICS_COORDINATOR_FOLDERS`, a list split on commas or the path delimiter,
 * empty by default (agent homes and container folders are always coordinators).
 */
function configuredCoordinatorFolders(): string[] {
  return (process.env.TOPICS_COORDINATOR_FOLDERS ?? "").split(new RegExp(`[,${delimiter}]`)).map((f) => f.trim().replace(/[\\/]+$/, "")).filter(Boolean);
}
const underFolder = (folder: string, root: string): boolean => folder === root || folder.startsWith(`${root}/`) || folder.startsWith(`${root}\\`);
export const isCoordinatorFolder = (folder: string | null | undefined): boolean =>
  !folder || isAgentHome(folder) || CONTAINER.test(folder) || configuredCoordinatorFolders().some((root) => underFolder(folder, root));

/** The folder whose week a spawn (or a message to a child) spends: the launcher's, or the target's for a coordinator. */
export function budgetFolderForLaunch(
  db: Database, sessionKey: string | null | undefined, launcherFolder: string | null, targetFolder: string | null | undefined,
): string | null {
  const own = sessionKey ? budgetFolderForSession(db, sessionKey, null) : null;
  if (own) return own;
  if (isCoordinatorFolder(launcherFolder) && realFolder(targetFolder) && !isCoordinatorFolder(targetFolder)) return targetFolder!;
  return launcherFolder;
}
