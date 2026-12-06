import type { BoardTask } from '../../lib/board';
import { NO_FILTERS, type BoardFilters } from './constants';
import { cardOwner, matchesChannels } from './cardOrigin';
import { taskWaitsOnPerson } from './boardLanes';

export function runInitiatorName(
  task: Pick<BoardTask, 'runInitiatorPersonName' | 'runInitiatorDeviceName'>,
): string {
  return task.runInitiatorPersonName || task.runInitiatorDeviceName || '';
}

/** What the filters need from outside the card: the name of the person using the app (for «you»). */
export interface FilterContext { personName: string | null }

/** Which axes to leave out, so a count can say what its own choice would show. */
export interface FilterSkip { owners?: boolean; channels?: boolean; needsMe?: boolean; forYou?: boolean }

/** Match one already-visible task. Every active axis is an additional gate. */
export function taskMatchesFilters(task: BoardTask, filters: BoardFilters, ctx: FilterContext = { personName: null }, skip: FilterSkip = {}): boolean {
  if (filters.priority.length > 0 && !filters.priority.includes(task.priority)) return false;
  if (filters.assignedTo.length > 0 && !filters.assignedTo.includes(task.assignedTo || '')) return false;
  if (filters.person.length > 0 && !filters.person.includes(task.lastActorPersonName || '')) return false;
  if (filters.computer.length > 0 && !filters.computer.includes(task.lastActorDeviceName || '')) return false;
  if (filters.initiator.length > 0 && !filters.initiator.includes(runInitiatorName(task))) return false;
  if (filters.runComputer.length > 0 && !filters.runComputer.includes(task.runComputerName || '')) return false;
  if (filters.text && !task.text.toLowerCase().includes(filters.text.toLowerCase())) return false;
  if (filters.projectId.length > 0 && !filters.projectId.includes(task.projectId)) return false;
  if (filters.labels.length > 0) {
    const labels = new Set(task.labels.map((label) => label.label));
    if (!filters.labels.every((label) => labels.has(label))) return false;
  }
  if (filters.hideInProgress && task.status === 'in_progress') return false;
  if (!skip.owners && filters.owners?.length && !filters.owners.includes(cardOwner(task, ctx.personName).key)) return false;
  if (!skip.channels && filters.channels?.length && !matchesChannels(task, filters.channels)) return false;
  if (!skip.needsMe && filters.needsMe && !taskWaitsOnPerson(task)) return false;
  if (!skip.forYou && filters.forYou && !taskWaitsOnPerson(task) && cardOwner(task, ctx.personName).kind !== 'me') return false;
  return true;
}

/** Where the last preset picked is kept, for every board: a board seen for the first time opens on it. */
export const BOARD_PRESET_STORAGE_KEY = 'topics.board.preset';
export type BoardPreset = 'forYou' | 'all';

export function presetFilters(preset: BoardPreset): Pick<BoardFilters, 'owners' | 'channels' | 'hideInProgress' | 'needsMe' | 'forYou'> {
  return preset === 'all'
    ? { owners: [], channels: [], hideInProgress: false, needsMe: false, forYou: false }
    : { owners: [], channels: [], hideInProgress: false, needsMe: false, forYou: true };
}

/**
 * The filters a board opens with. A board with its own saved filters keeps
 * them; one saved before the origin axes existed (`v` below 2), or never
 * saved, opens on the last preset the person picked, «For you» by default (a saved
 * 'mine', the old name of that preset, lands there too). Filters saved with the
 * old «My work» shape (owners me + board, in-progress hidden) become «For you».
 */
export function initialBoardFilters(stored: string | null, lastPreset: string | null): BoardFilters {
  let parsed: (Partial<BoardFilters> & { v?: number }) | null = null;
  try { parsed = stored ? JSON.parse(stored) : null; } catch { parsed = null; }
  const origin = parsed && (parsed.v ?? 0) >= 2 ? {} : presetFilters(lastPreset === 'all' ? 'all' : 'forYou');
  const { v: _v, ...rest } = parsed ?? {};
  const owners = rest.owners ?? [];
  const oldMyWork = owners.length === 2 && owners.includes('me') && owners.includes('board') && !!rest.hideInProgress && !(rest.channels?.length);
  return { ...NO_FILTERS, ...rest, ...(oldMyWork ? presetFilters('forYou') : origin) };
}
