/**
 * What the saved UI state says about the old container projects, rewritten as
 * they become folders: their pins pass to the folder and their windows close.
 * An open window alone would keep the row of the archived project next to the
 * folder that replaces it (`buildSidebarItems`).
 */
import { realpathSync } from "node:fs";
import { folderPinKey, projectItemKey } from "../../shared/sidebar-folders";
import { projectPaneId, projectPathOfPaneId } from "../lib/canonical-pane-state";

/** The record that holds the open windows (`PANE_STORE_KEY` of `routes/ui-state.ts`). */
const PANE_RECORD = "pane-store-v2";

export interface ConvertedContainer {
  path: string;
  folderId: string;
}

type Fields = Record<string, unknown>;
const isRecord = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const trimmed = (path: string): string => path.replace(/[\\/]+$/, "");

const real = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

/** A pin of the container, in either spelling of the key, becomes the folder's. */
function movePins(value: Fields, containers: readonly ConvertedContainer[]): boolean {
  const moved = new Map<unknown, string>();
  for (const c of containers) {
    moved.set(projectItemKey(c.path), folderPinKey(c.folderId));
    moved.set(projectPaneId(c.path), folderPinKey(c.folderId));
  }
  if (!list(value.pinnedItems).some((id) => moved.has(id))) return false;
  const swap = (ids: unknown[]) => [...new Set(ids.map((id) => moved.get(id) ?? id))];
  value.pinnedItems = swap(list(value.pinnedItems));
  for (const row of list(value.pinnedLayout)) {
    if (isRecord(row) && Array.isArray(row.keys)) row.keys = row.keys.map((id) => moved.get(id) ?? id);
  }
  return true;
}

/** Every id under which this record names a container's window, the canonical one included. */
function windowIds(value: Fields, containers: readonly ConvertedContainer[]): Set<string> {
  const paths = new Set(containers.flatMap((c) => [trimmed(c.path), real(c.path) ?? trimmed(c.path)]));
  const ids = new Set(containers.map((c) => projectPaneId(c.path)));
  const named = [
    ...Object.keys(isRecord(value.panes) ? value.panes : {}),
    ...Object.values(isRecord(value.groups) ? value.groups : {}).flatMap((g) => (isRecord(g) ? list(g.paneIds) : [])),
    ...list(value.closedStack).map((r) => (isRecord(r) ? r.id : null)),
  ];
  for (const id of named) {
    if (typeof id !== "string") continue;
    const path = projectPathOfPaneId(id);
    if (path !== null && (paths.has(trimmed(path)) || paths.has(real(path) ?? trimmed(path)))) ids.add(id);
  }
  return ids;
}

/**
 * Takes the containers' windows out of the pane snapshot and marks them closed
 * for good: a device still holding one drops it instead of sending it back, and
 * its «recently closed» record with it (`archivedAt`).
 */
function closeWindows(value: Fields, containers: readonly ConvertedContainer[], now: number): boolean {
  if (!isRecord(value.panes)) return false;
  const gone = windowIds(value, containers);
  const isGone = (id: unknown) => typeof id === "string" && gone.has(id);
  for (const id of gone) delete value.panes[id];
  if (isRecord(value.groups)) {
    for (const [groupId, group] of Object.entries(value.groups)) {
      if (!isRecord(group) || !Array.isArray(group.paneIds) || !group.paneIds.some(isGone)) continue;
      group.paneIds = group.paneIds.filter((id) => !isGone(id));
      if ((group.paneIds as unknown[]).length > 0 || groupId === "group:default") continue;
      delete value.groups[groupId];
      if (Array.isArray(value.groupOrder)) value.groupOrder = value.groupOrder.filter((id) => id !== groupId);
    }
  }
  if (Array.isArray(value.closedStack)) value.closedStack = value.closedStack.filter((r) => !(isRecord(r) && isGone(r.id)));
  if (isGone(value.focusedPaneId)) value.focusedPaneId = null;
  const tombstones: Fields = isRecord(value.tombstones) ? value.tombstones : {};
  for (const id of gone) tombstones[id] = { at: now, seq: 0, archivedAt: now };
  value.tombstones = tombstones;
  return true;
}

/** Rewrites one saved record in place; false when it names none of the containers. */
export function rewriteContainerRecord(key: string, value: unknown, containers: readonly ConvertedContainer[], now: number): boolean {
  if (!isRecord(value) || containers.length === 0) return false;
  const pins = movePins(value, containers);
  const windows = key === PANE_RECORD && closeWindows(value, containers, now);
  return pins || windows;
}
