/**
 * Pure grouping logic for runs of consecutive tool calls (CHAT-TOOL-02).
 *
 * A run of settled calls collapses into ONE summary row with per-tool counts
 * ("Read ×5 · Edit ×3 · Bash ×4") — the drill-down re-uses the existing
 * per-call <ToolCallRow>. Kept free of React so it unit-tests under bun:test.
 */

import type { ToolCall } from '../../types';
import { resolveToolDetail, buildToolDisplayLabel } from './toolDetail';
import { formatTokens as sharedFormatTokens } from '../../lib/formatTokens';
import { isAwaitingHuman } from '../../../../shared/types';
import { coalesceBrowserOpens, type BrowserMarker } from './browserOpens';
import { viewOf, type ViewOpen } from './viewOpens';

/** Runs shorter than this render as plain per-call rows (no group chrome). */
export const GROUP_MIN = 3;

export type ToolGroupSegment =
  | { kind: 'aggregate'; tools: ToolCall[] }
  | { kind: 'solo'; tool: ToolCall }
  /** A page the agent opened (CHAT-BROWSER-01): drawn as a marker, never folded. */
  | { kind: 'browser'; marker: BrowserMarker }
  /** A generative view (GENUI-01): drawn as a block, never folded. */
  | { kind: 'view'; tool: ToolCall; view: ViewOpen };

/**
 * Calls that must NEVER fold into an aggregate:
 *  - `waiting_for_input` — the inline form is the row's whole reason to exist;
 *  - sub-agents (Task) — the live action log is the primary signal;
 *  - an ANSWERED question (or plan): the choice the person made is a fact of
 *    the conversation, and its row says it closed (`QuestionAnswerRecap`).
 *    Folded into "N actions" it was out of sight again, the same complaint of
 *    04/10 one level up.
 * Errors stay IN the aggregate; the summary surfaces their count instead.
 */
export function isSoloTool(tc: ToolCall): boolean {
  if (isAwaitingHuman(tc.status)) return true;
  if (tc.userResponse) return true;
  const type = resolveToolDetail(tc).type;
  return type === 'sub_agent' || type === 'task_card';
}

/** A call the agent is still on: running, or queued to run. Not settled. */
export function isActiveTool(tc: ToolCall): boolean {
  const status = tc.status ?? 'pending';
  return status === 'pending' || status === 'running';
}

/**
 * A call announced but not started: the native runtime runs the calls of a
 * round one after the other, and the ones behind wait as `pending`. Still
 * active (the turn is not done with it), but not running: no spinner, no clock.
 */
export function isQueuedTool(tc: ToolCall): boolean {
  return tc.status === 'pending';
}

/** Split a consecutive run into aggregatable stretches and solo rows, in order. */
export function partitionToolGroup(tools: ToolCall[]): ToolGroupSegment[] {
  const segments: ToolGroupSegment[] = [];
  const browserOpens = coalesceBrowserOpens(tools);
  for (const tc of tools) {
    const marker = browserOpens.get(tc.id);
    // A later opening of a context already marked lives inside that marker.
    if (marker === null) continue;
    if (marker) {
      segments.push({ kind: 'browser', marker });
      continue;
    }
    const view = viewOf(tc);
    if (view) {
      segments.push({ kind: 'view', tool: tc, view });
      continue;
    }
    if (isSoloTool(tc)) {
      segments.push({ kind: 'solo', tool: tc });
      continue;
    }
    const last = segments[segments.length - 1];
    if (last && last.kind === 'aggregate') last.tools.push(tc);
    else segments.push({ kind: 'aggregate', tools: [tc] });
  }
  return segments;
}

export interface ToolGroupSummary {
  total: number;
  /** Canonical display names (Read/Edit/Shell/…) with occurrence counts,
   *  sorted by count desc then name. */
  counts: Array<{ name: string; count: number }>;
  errors: number;
  /** Started and not settled (`running`, or no status on an old row). */
  running: number;
  /** Announced and not started yet (`pending`): see `isQueuedTool`. */
  queued: number;
  /** Wall-clock span of the run — first startedAt → last endedAt — when both
   *  bounds exist. Absent for legacy rows without timestamps. */
  durationMs?: number;
  /** Quando è cominciata la corsa. Serve al gruppo ANCORA VIVO, che di durata
   *  non ne ha una (manca l'ultimo `endedAt`) e restava senza nessun numero
   *  mentre una riga singola in corso il suo cronometro ce l'ha: il momento in
   *  cui si vorrebbe sapere da quanto va avanti è proprio quello. */
  startedAt?: number;
  /** Somma del costo delle azioni del gruppo, in centesimi. Presente solo se
   *  almeno una riga porta un costo (messaggi vecchi non ne hanno). */
  costCents?: number;
  /** Somma dei token attribuiti, fallback quando il prezzo manca. */
  tokens?: number;
}

export function summarizeToolGroup(tools: ToolCall[]): ToolGroupSummary {
  const byName = new Map<string, number>();
  let errors = 0;
  let running = 0;
  let queued = 0;
  let firstStart: number | undefined;
  let lastEnd: number | undefined;
  let costCents: number | undefined;
  let tokens: number | undefined;
  for (const tc of tools) {
    const name = buildToolDisplayLabel(resolveToolDetail(tc), tc.name).name;
    byName.set(name, (byName.get(name) ?? 0) + 1);
    if (tc.status === 'error') errors++;
    else if (isQueuedTool(tc)) queued++;
    else if (isActiveTool(tc)) running++;
    if (typeof tc.startedAt === 'number') {
      firstStart = firstStart === undefined ? tc.startedAt : Math.min(firstStart, tc.startedAt);
    }
    if (typeof tc.endedAt === 'number') {
      lastEnd = lastEnd === undefined ? tc.endedAt : Math.max(lastEnd, tc.endedAt);
    }
    // Somma i costi/token delle azioni: il gruppo mostra il totale della sua
    // parte del turno, non la ripete riga per riga.
    if (typeof tc.costCents === 'number') costCents = (costCents ?? 0) + tc.costCents;
    if (typeof tc.tokens === 'number') tokens = (tokens ?? 0) + tc.tokens;
  }
  const counts = [...byName.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const durationMs =
    firstStart !== undefined && lastEnd !== undefined && lastEnd >= firstStart
      ? lastEnd - firstStart
      : undefined;
  return {
    total: tools.length,
    counts,
    errors,
    running,
    queued,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(firstStart !== undefined ? { startedAt: firstStart } : {}),
    ...(costCents !== undefined ? { costCents } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
  };
}

/**
 * The first failed call of the run and the first non-empty line of its error:
 * what the failure badge quotes in its title and opens the group on. `error`
 * before `result`, because it is the field the provider fills on purpose; the
 * result is the fallback for old rows.
 */
export function firstFailedTool(tools: ToolCall[]): { id: string; firstLine: string } | null {
  const tc = tools.find((t) => t.status === 'error');
  if (!tc) return null;
  const text = typeof tc.error === 'string' && tc.error.trim() ? tc.error : typeof tc.result === 'string' ? tc.result : '';
  const firstLine = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  return { id: tc.id, firstLine: firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine };
}

/**
 * La corsa è fallita per INTERO: nessuna azione si è salvata.
 *
 * È l'unica condizione che autorizza il rosso sul titolo del gruppo. Prima
 * bastava `errors > 0`: una `Read` andata male su cinque tingeva di rosso la
 * riga intera, e il colore diceva «qui non è successo niente di buono» dove
 * quattro azioni su cinque erano invece riuscite. Quanti fallimenti ci sono
 * stati lo dice già il badge accanto al titolo, con il numero; il colore è
 * l'ultimo gradino, e si accende solo quando non c'è più niente da salvare.
 *
 * Un gruppo vuoto non è «tutto fallito»: senza azioni non c'è esito.
 */
export function isWhollyFailed(summary: Pick<ToolGroupSummary, 'errors' | 'total'>): boolean {
  return summary.total > 0 && summary.errors === summary.total;
}

/** Costo in centesimi → stringa breve per la riga del tool: `$0.0012` sotto un
 *  dollaro (quattro decimali, un'azione costa poco), `$1.20` sopra. Torna ''
 *  per zero/non-finito così il chiamante può ometterlo. */
export function formatCostCents(cents: number, locale: string = 'en'): string {
  if (!Number.isFinite(cents) || cents <= 0) return '';
  const usd = cents / 100;
  const fmt = (v: number) => new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
  // Never more than two decimals: a smaller figure reads as "less than a cent", the exact one is on hover.
  return usd < 0.005 ? `<${fmt(0.01)}` : fmt(usd);
}

/** Token → stringa compatta: `1.2k`, `340`, `1.5M`. Il fallback quando il
 *  prezzo del modello non è noto. */
export function formatTokensCompact(tokens: number): string {
  // Variante compatta: il vuoto (non "0") quando non c'e' niente da mostrare,
  // e un decimale solo sotto i 10k. Il resto — incluso il confine con i
  // milioni, che qui stampava "1000k" a 999.600 — e' lib/formatTokens.
  if (!Number.isFinite(tokens) || tokens <= 0) return '';
  return sharedFormatTokens(tokens, { decimals: tokens < 10_000 ? 1 : 0, millionDecimals: 1 });
}

/** "Read ×5 · Edit ×3" — the counts joined for the summary header. */
const TRANSLATED_TOOL_NAMES = new Set(['Shell', 'Sub-agent', 'Read', 'Edit', 'Write', 'Todo', 'Search', 'Fetch', 'Plan', 'Background', 'Wait', 'AskUserQuestion']);

/** The row name in the interface language; names without a catalogue entry stay as the tool calls them. */
export function toolNameLabel(name: string, tr: (key: string) => string): string {
  return TRANSLATED_TOOL_NAMES.has(name) ? tr(`chat.tool.name.${name}`) : name;
}

export function formatToolCounts(counts: ToolGroupSummary['counts'], tr?: (key: string) => string): string {
  return counts
    .map((c) => {
      const name = tr ? toolNameLabel(c.name, tr) : c.name;
      return c.count > 1 ? `${name} ×${c.count}` : name;
    })
    .join(' · ');
}

/** Human duration: "0.8s" under 10s, "41s" under a minute, "1m 05s" under an
 *  hour, "1h 02m" above (seconds dropped at the hour scale). */
export function formatDurationMs(ms: number, locale: string = 'en'): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  // The decimal separator follows the interface language: «0,9s» in Italian (CHAT-USAB-10).
  if (ms < 10_000) return `${new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(ms / 1000)}s`;
  const totalS = Math.round(ms / 1000);
  if (totalS < 60) return `${totalS}s`;
  const totalM = Math.floor(totalS / 60);
  if (totalM < 60) return `${totalM}m ${String(totalS % 60).padStart(2, '0')}s`;
  const h = Math.floor(totalM / 60);
  return `${h}h ${String(totalM % 60).padStart(2, '0')}m`;
}
