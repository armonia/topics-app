/**
 * The ui_state side of «Archive project» (PROJECT-16): what the gesture takes
 * away from the records, and the note of it that «Restore project» reads back.
 *
 * The note is one row per folder, `project-archive:<hash>`. It is kept on the
 * server because restoring may happen after a reload or on another device, and
 * it names only what the gesture closed: a chat archived before it stays so.
 */
import type { Database } from "bun:sqlite";
import { canonicalProjectPath } from "../lib/canonical-project-path";
import { projectHash, projectPanesKey } from "../../shared/project-keys";
import { mutateAllUiState, unpinProjectFromUiState } from "./topics-ui-state";

export const PROJECT_ARCHIVE_PREFIX = "project-archive:";

type Broadcast = Parameters<typeof mutateAllUiState>[1];
type Json = Record<string, unknown>;
/** A `ui_state` value, as much of it as this file reads. */
interface Stored extends Json {
  nonChatPanes?: { id?: string }[];
  openChatTopicIds?: string[];
  activeChatTopicId?: string;
  pinnedItems?: string[];
}

export interface UnpinContents { topicIds: readonly string[]; paneIds?: readonly string[] }

export interface ProjectArchiveNote {
  path: string;
  /** The folder of the project the gesture was made on: its working copies restore with it. */
  root: string;
  topicIds: string[];
  /** Tab records of the folder, as they were. */
  records: Record<string, Json>;
  /** The browser windows of the closed chats. */
  windows: Record<string, Json>;
  /** Pins taken away, each with the place it had. */
  pins: Record<string, [number, string][]>;
  /** What only the client that archived knows (open tabs, split geometry); not read here. */
  remember?: unknown;
}

const noteKey = (projectPath: string) => `${PROJECT_ARCHIVE_PREFIX}${projectHash(projectPath)}`;

const recordKeysOf = (projectPath: string) =>
  new Set([projectPanesKey(projectPath), projectPanesKey(canonicalProjectPath(projectPath))]);

function readValue<T = Stored>(db: Database, key: string): T | null {
  const row = db.query("SELECT value FROM ui_state WHERE key = ?").get(key) as { value: string } | null;
  try {
    return row ? (JSON.parse(row.value) as T) : null;
  } catch {
    return null;
  }
}

/** Writes one row with a fresh server_seq (PANE-02) and returns it. */
function writeValue(db: Database, key: string, value: unknown): number {
  const { maxSeq } = db.query("SELECT COALESCE(MAX(server_seq), 0) AS maxSeq FROM ui_state").get() as { maxSeq: number };
  db.run(
    `INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at)
     VALUES (?, ?, 2, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, payload_version = 2,
       server_seq = excluded.server_seq, updated_at = datetime('now')`,
    [key, JSON.stringify(value), maxSeq + 1],
  );
  return maxSeq + 1;
}

/** Every pin the gesture removes. */
function pinsToDrop(db: Database, projectPath: string, unpinContents?: UnpinContents): Set<string> {
  const pins = new Set([`project:${projectPath}`, ...(unpinContents?.topicIds ?? []), ...(unpinContents?.paneIds ?? [])]);
  if (!unpinContents) return pins;
  for (const key of recordKeysOf(projectPath)) {
    for (const pane of readValue(db, key)?.nonChatPanes ?? []) if (typeof pane?.id === "string") pins.add(pane.id);
  }
  return pins;
}

/** Where the dropped pins are, record by record. */
function takenPins(db: Database, drop: ReadonlySet<string>): ProjectArchiveNote["pins"] {
  const out: ProjectArchiveNote["pins"] = {};
  for (const row of db.query("SELECT key, value FROM ui_state").all() as { key: string; value: string }[]) {
    if (row.key.startsWith(PROJECT_ARCHIVE_PREFIX)) continue;
    let pinned: unknown;
    try { pinned = JSON.parse(row.value)?.pinnedItems; } catch { continue; }
    if (!Array.isArray(pinned)) continue;
    const taken = pinned.flatMap((id, at): [number, string][] => (drop.has(id) ? [[at, id]] : []));
    if (taken.length) out[row.key] = taken;
  }
  return out;
}

/**
 * An archived project must leave the sidebar: its pin would keep the row alive.
 * The gesture archives the row before it asks for the chats, so the pin is read
 * before it goes, or no restore would know of it. The note takes its
 * `server_seq` after the records the clients see.
 */
export function unpinArchivedProject(db: Database, broadcastToAll: Broadcast, projectPath: string): void {
  const pins = takenPins(db, new Set([`project:${projectPath}`]));
  unpinProjectFromUiState(db, broadcastToAll, projectPath);
  if (!Object.keys(pins).length) return;
  const older = readValue<ProjectArchiveNote>(db, noteKey(projectPath));
  writeValue(db, noteKey(projectPath), {
    path: projectPath, root: projectPath, topicIds: [], records: {}, windows: {},
    ...older, pins: { ...older?.pins, ...pins },
  });
}

const holdsTabs = (record: Stored | null) => !!(record?.nonChatPanes?.length || record?.openChatTopicIds?.length);

const union = <T>(first: readonly T[], then: readonly T[], id: (item: T) => unknown): T[] => {
  const seen = new Set(first.map(id));
  return [...first, ...then.filter((item) => !seen.has(id(item)))];
};

/**
 * Writes down what the gesture is about to close. Must run BEFORE the chats'
 * purge, which already takes tabs and browser windows away.
 */
export function noteProjectArchive(
  db: Database,
  projectPath: string,
  closing: { topicIds: string[]; windowIds: readonly string[]; root?: string; remember?: unknown; unpinContents?: UnpinContents },
): void {
  const note: ProjectArchiveNote = {
    path: projectPath, root: closing.root || projectPath, topicIds: closing.topicIds,
    records: {}, windows: {}, pins: {}, remember: closing.remember,
  };
  for (const key of recordKeysOf(projectPath)) {
    const record = readValue(db, key);
    if (!record || !holdsTabs(record)) continue;
    const { nonChatPanes, openChatTopicIds, activeChatTopicId } = record;
    note.records[key] = { nonChatPanes, openChatTopicIds, activeChatTopicId };
  }
  for (const id of closing.windowIds) {
    const window = readValue(db, `topic-browser:${id}`);
    if (window) note.windows[`topic-browser:${id}`] = window;
  }
  note.pins = takenPins(db, pinsToDrop(db, projectPath, closing.unpinContents));
  const older = readValue<ProjectArchiveNote>(db, noteKey(projectPath));
  if (older) {
    // A repeat that closes nothing keeps what only the first call was told.
    const closedSomething = note.topicIds.length || Object.keys(note.records).length;
    note.topicIds = union(older.topicIds, note.topicIds, (id) => id);
    note.records = { ...older.records, ...note.records };
    note.windows = { ...older.windows, ...note.windows };
    note.pins = { ...older.pins, ...note.pins };
    note.remember = closedSomething ? (note.remember ?? older.remember) : (older.remember ?? note.remember);
  }
  writeValue(db, noteKey(projectPath), note);
}

/**
 * Empties the tab record of the folder and drops its pin. The sidebar lists a
 * project from that record too (a browser pane, a file), and every client
 * mirrors it, so emptied only on the device that archived, the row came back on
 * the next load. `unpinContents` is for a folder with no `projects` row: nothing
 * can mark it archived, so the pins that would keep its row up (its chats', its
 * tabs', `paneIds` of its closed browsers) go too.
 */
export function clearProjectFromUiState(
  db: Database,
  broadcastToAll: Broadcast,
  projectPath: string,
  unpinContents?: UnpinContents,
): { ok: true } | { ok: false; error: string } {
  const recordKeys = recordKeysOf(projectPath);
  const pins = pinsToDrop(db, projectPath, unpinContents);
  return mutateAllUiState(db, broadcastToAll, "clearProjectFromUiState", projectPath, (parsed, _path, key) => {
    if (recordKeys.has(key)) {
      if (!holdsTabs(parsed)) return false;
      parsed.nonChatPanes = [];
      parsed.openChatTopicIds = [];
      delete parsed.activeChatTopicId;
      return true;
    }
    if (!Array.isArray(parsed?.pinnedItems)) return false;
    const kept = parsed.pinnedItems.filter((id: unknown) => !pins.has(id as string));
    if (kept.length === parsed.pinnedItems.length) return false;
    parsed.pinnedItems = kept;
    return true;
  });
}

/** The notes «Restore project» reads for this folder: its own and its working copies'. */
export function projectArchiveNotes(db: Database, projectPath: string): ProjectArchiveNote[] {
  const rows = db.query("SELECT value FROM ui_state WHERE substr(key, 1, length(?1)) = ?1 ORDER BY key")
    .all(PROJECT_ARCHIVE_PREFIX) as { value: string }[];
  return rows.flatMap((row) => {
    try {
      const note = JSON.parse(row.value) as ProjectArchiveNote;
      return note.path === projectPath || note.root === projectPath ? [note] : [];
    } catch {
      return [];
    }
  });
}

/** Puts back tabs, browser windows and pins, then forgets the notes. */
export function restoreProjectArchive(
  db: Database,
  broadcastToAll: Broadcast,
  notes: readonly ProjectArchiveNote[],
): void {
  const written: { key: string; value: unknown; server_seq: number }[] = [];
  const write = (key: string, value: unknown) => written.push({ key, value, server_seq: writeValue(db, key, value) });
  db.transaction(() => {
    for (const note of notes) {
      for (const [key, record] of Object.entries(note.records)) {
        const now = readValue(db, key) ?? {};
        write(key, {
          ...now,
          nonChatPanes: union((record as Stored).nonChatPanes ?? [], now.nonChatPanes ?? [], (pane) => pane?.id),
          openChatTopicIds: union((record as Stored).openChatTopicIds ?? [], now.openChatTopicIds ?? [], (id) => id),
          ...(record.activeChatTopicId ? { activeChatTopicId: record.activeChatTopicId } : {}),
        });
      }
      for (const [key, window] of Object.entries(note.windows)) if (!readValue(db, key)) write(key, window);
      for (const [key, taken] of Object.entries(note.pins)) {
        const state = readValue(db, key);
        if (!state || !Array.isArray(state.pinnedItems)) continue;
        for (const [at, id] of taken) if (!state.pinnedItems!.includes(id)) state.pinnedItems!.splice(at, 0, id);
        write(key, state);
      }
      db.run("DELETE FROM ui_state WHERE key = ?", [noteKey(note.path)]);
    }
  }).immediate();
  for (const row of written) broadcastToAll({ type: "ui-state:updated", ...row, payload_version: 2 });
}
