/**
 * WHERE A QUESTION IS SEEN. One rule for the whole column: every open question
 * is counted exactly once, on the drawn row nearest to its chat. Drawn, the
 * chat says it itself; folded away or with no row, the first row above it that
 * is drawn does: its mother, its project, the project it is merged into, its
 * group, its section, its tile.
 *
 * One case has two places on purpose: a pinned chat of a project is drawn as a
 * tile and again among the project's rows. Both ARE the chat, so both say it,
 * like their notification number.
 *
 * `columnRows` says which rows are drawn and `placeQuestions` gives the
 * questions out, both pure. The rows only read their own share: a row that
 * counted for itself missed, or counted twice, a different case each time.
 */
import { createContext, useContext } from 'react';
import type { SidebarItem } from '@/lib/buildSidebarItems';
import type { FolderNode } from '@/lib/sidebarFolderRows';
import { topicBySessionKey } from '@/lib/topicList';
import type { Topic } from '../../types';
import { projectRootOf } from '../../state/projectRoots';

export interface ColumnRow {
  /** What the row asks its share by; absent for what draws no chip (a tab of the strip says its own). */
  key?: string;
  /** Whom the row answers for: a chat, `terminal:<id>`, `project:<path>`, `space:<id>`. */
  ids: readonly string[];
  /** Drawn under it. */
  shown: readonly ColumnRow[];
  /** Folded away under it. */
  folded: readonly ColumnRow[];
}

export interface ColumnState {
  /** The children of a chat or of a terminal are unrolled. */
  isOpen: (item: SidebarItem) => boolean;
  isProjectOpen: (item: SidebarItem) => boolean;
  isTileOpen: (item: SidebarItem) => boolean;
  /** The chat a folded project keeps in sight under its header. */
  frontChatOf: (project: SidebarItem) => string | undefined;
}

export const tileKey = (id: string) => `tile:${id}`;
export const spaceKey = (id: string) => `space:${id}`;
export const sectionKeyOf = (key: string) => `section:${key}`;

const idsOf = (item: SidebarItem): string[] =>
  item.topic ? [item.topic.id] : item.type === 'project' && item.projectPath ? [`project:${item.projectPath}`] : [item.id];

export function rowOf(item: SidebarItem, state: ColumnState): ColumnRow {
  const under = (items: readonly SidebarItem[] | undefined) => (items ?? []).map((i) => rowOf(i, state));
  if (item.type !== 'project') {
    const kids = under(item.subAgents);
    return { key: item.id, ids: idsOf(item), ...(state.isOpen(item) ? { shown: kids, folded: [] } : { shown: [], folded: kids }) };
  }
  if (state.isProjectOpen(item)) return { key: item.id, ids: idsOf(item), shown: under(item.children), folded: [] };
  const front = state.frontChatOf(item);
  return {
    key: item.id, ids: idsOf(item),
    shown: under(item.children?.filter((c) => c.id === front)),
    folded: under(item.children?.filter((c) => c.id !== front)),
  };
}

/** A pinned tile: a project's rows are drawn in its band; a chat's sub-agents have no place there. */
export function tileOf(item: SidebarItem, state: ColumnState): ColumnRow {
  const kids = (item.type === 'project' ? item.children : item.subAgents)?.map((i) => rowOf(i, state)) ?? [];
  return { key: tileKey(item.id), ids: idsOf(item), ...(item.type === 'project' && state.isTileOpen(item) ? { shown: kids, folded: [] } : { shown: [], folded: kids }) };
}

/** A group or a section: its rows are drawn while it is open. */
export const boxOf = (key: string, open: boolean, rows: readonly ColumnRow[]): ColumnRow =>
  ({ key, ids: [key], ...(open ? { shown: rows, folded: [] } : { shown: [], folded: rows }) });

/**
 * One of the person's folders, with what is filed in it: those rows are drawn
 * here and nowhere else. No key: folded, the folder counts its chats by itself.
 */
export const folderOf = (node: FolderNode, searching: boolean, row: (item: SidebarItem) => ColumnRow): ColumnRow => {
  const rows = node.entries.map((e) => ('folder' in e ? folderOf(e.folder, searching, row) : row(e.item)));
  return { ids: [], ...(node.folder.open || searching ? { shown: rows, folded: [] } : { shown: [], folded: rows }) };
};

/** Whom to ask next for a subject with no row at all, nearest first: `project:` its parent, a chat its mother and its project. */
export function climbFrom(
  topics: Record<string, Topic>,
  mergedParentOf: (projectPath: string) => string | undefined,
  spaceOf: (paneId: string) => string | undefined,
): (id: string) => readonly string[] {
  return (id) => {
    const space = (paneId: string) => { const s = spaceOf(paneId); return s === undefined ? [] : [spaceKey(s)]; };
    if (id.startsWith('project:')) {
      const path = id.slice('project:'.length);
      const parent = mergedParentOf(path);
      return [...(parent === undefined ? [] : [`project:${parent}`]), ...space(`project:${encodeURIComponent(path)}`)];
    }
    const topic = topics[id];
    if (!topic) return space(id);
    const mother = topic.subagentOf ?? topic.adoptedBy;
    return [
      ...(mother ? [topicBySessionKey(topics, mother)?.id ?? `terminal:${mother}`] : []),
      ...(topic.projectPath ? [`project:${projectRootOf(topic.projectPath)}`] : []),
      ...space(id),
    ];
  };
}

export type QuestionPlaces = ReadonlyMap<string, readonly string[]>;

/** Which chats each row speaks for. A chat with no row and nobody above it is left out: the bell still lists it. */
export function placeQuestions(rows: readonly ColumnRow[], asking: Iterable<string>, climb: (id: string) => readonly string[]): QuestionPlaces {
  const home = new Map<string, ColumnRow>();
  const own = new Map<string, ColumnRow[]>();
  const folded: [ColumnRow, readonly ColumnRow[]][] = [];
  const take = (id: string, row: ColumnRow) => { if (!home.has(id)) home.set(id, row); };
  const draw = (row: ColumnRow) => {
    for (const id of row.ids) { take(id, row); own.set(id, [...(own.get(id) ?? []), row]); }
    row.shown.forEach(draw);
    folded.push([row, row.folded]);
  };
  rows.forEach(draw);
  // Only after every drawn row: one folded here may be drawn elsewhere.
  const fold = (row: ColumnRow, hidden: readonly ColumnRow[]) => {
    for (const h of hidden) { for (const id of h.ids) take(id, row); fold(row, h.shown); fold(row, h.folded); }
  };
  for (const [row, hidden] of folded) fold(row, hidden);

  const find = (id: string, seen: Set<string>): ColumnRow | undefined => {
    if (seen.has(id)) return undefined;
    seen.add(id);
    const row = home.get(id);
    if (row) return row;
    for (const next of climb(id)) { const above = find(next, seen); if (above) return above; }
    return undefined;
  };
  const places = new Map<string, string[]>();
  for (const id of asking) {
    const above = find(id, new Set());
    for (const { key } of own.get(id) ?? (above ? [above] : [])) {
      if (key !== undefined) places.set(key, [...(places.get(key) ?? []), id]);
    }
  }
  return places;
}

const NOWHERE: QuestionPlaces = new Map();
const NO_CHATS: readonly string[] = [];
/** Filled by the tree, which alone knows what is drawn. */
export const QuestionPlacesContext = createContext<QuestionPlaces>(NOWHERE);
/** The chats whose questions this row counts: its own, and those nobody nearer can. */
export const useQuestionsHere = (key: string): readonly string[] => useContext(QuestionPlacesContext).get(key) ?? NO_CHATS;
