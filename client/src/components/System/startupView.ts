/**
 * STARTUP VIEW: what a harness session reads before its first word, measured
 * from its transcript (`GET /api/harness-startup`, contract in
 * `shared/harness-startup.ts`), turned into what the page draws. Pure:
 * `SystemStartup` feeds it the answer and the switches it touched.
 *
 * Groups come in one fixed order and the rows inside a group heaviest first,
 * each with its share of the total. A tool server's switch, and a built-in
 * tool's, reads the deny list: a tool switched off stays listed even when the
 * measured session never loaded it, so it can be switched back on from the
 * same place. A skill's state reads `skillOverrides`, and a skill with an
 * override stays listed even when the measured listing no longer names it.
 */
import {
  SKILL_STATES, STARTUP_GROUPS,
  type HarnessStartupSettings, type SkillState, type Startup, type StartupGroup, type StartupLayerKind,
} from '../../../../shared/harness-startup';

/** The deny rules a switch may write: the two shapes the route accepts. */
const SWITCH_RULE = /^(mcp__[\w.-]+(__[\w.-]+)?|[A-Z][A-Za-z]+)$/;

export interface SkillRow {
  name: string;
  /** `null` for a skill the measured listing does not name (its override hides it). */
  tokens: number | null;
  /** `null`: an override value this page does not offer (written by hand); no choice is marked. */
  state: SkillState | null;
}

export interface ToolRow {
  name: string;
  tokens: number;
  /** The rule that switches this one tool off; absent when the name is not a rule the route accepts. */
  deny?: string;
  on: boolean;
  nextSession: boolean;
}

export interface StartupRow {
  key: string;
  /** `switched`: a deny rule the measured session never loaded. */
  kind: StartupLayerKind | 'switched';
  label: string;
  /** `null` for a switched tool the measured session did not load. */
  tokens: number | null;
  percent: number | null;
  path?: string;
  /** Contradictions between rules that name this file. */
  conflicts?: string[];
  /** Tool server (or a switched tool): the rule its switch writes, and whether it is on. */
  deny?: string;
  on?: boolean;
  /** The switch says something different from what the measured session loaded. */
  nextSession?: boolean;
  /** The skill listing: one control per skill. */
  skills?: SkillRow[];
  /** The built-in tools: one switch per tool. */
  tools?: ToolRow[];
}

export interface StartupGroupView {
  group: StartupGroup;
  tokens: number;
  percent: number;
  rows: StartupRow[];
}

export interface StartupView {
  total: number;
  estimated: boolean;
  groups: StartupGroupView[];
}

/** Share of the total with one decimal; nothing to share is zero, never NaN. */
export function percentOf(tokens: number, total: number): number {
  return total > 0 ? Math.round((tokens / total) * 1000) / 10 : 0;
}

export function skillState(value: string | undefined): SkillState | null {
  if (value === undefined) return 'on';
  return (SKILL_STATES as readonly string[]).includes(value) ? (value as SkillState) : null;
}

/**
 * `mcp__docs` reads `docs`, `mcp__docs__search` reads `docs / search`, a built-in
 * tool its own name. A server known by an opaque id reads the name it was learned under.
 */
export function ruleLabel(rule: string, serverNames: Readonly<Record<string, string>> = {}): string {
  const [server = '', tool] = rule.replace(/^mcp__/, '').split('__');
  const name = rule.startsWith('mcp__') ? (serverNames[server] ?? server) : server;
  return tool ? `${name} / ${tool}` : name;
}

const byWeight = <T extends { tokens: number | null; name?: string; label?: string }>(a: T, b: T) =>
  (b.tokens ?? -1) - (a.tokens ?? -1) || (a.label ?? a.name ?? '').localeCompare(b.label ?? b.name ?? '');

function skillRows(items: { name: string; tokens: number }[], overrides: Record<string, string>): SkillRow[] {
  const listed = new Map(items.map((i) => [i.name, i.tokens]));
  const names = [...new Set([...listed.keys(), ...Object.keys(overrides)])];
  return names.map((name) => ({ name, tokens: listed.get(name) ?? null, state: skillState(overrides[name]) })).sort(byWeight);
}

function toolRows(items: { name: string; tokens: number }[], deny: ReadonlySet<string>): ToolRow[] {
  return items.map((i) => {
    const on = !deny.has(i.name);
    return { name: i.name, tokens: i.tokens, ...(SWITCH_RULE.test(i.name) ? { deny: i.name } : {}), on, nextSession: !on };
  }).sort(byWeight);
}

/**
 * The rows of every group. `touched` holds the deny rules switched on this
 * page: a tool switched back on that the measured session never loaded stays
 * in the list until the next measure, instead of vanishing under the pointer
 * that switched it.
 */
export function startupView(
  latest: Startup,
  settings: HarnessStartupSettings,
  touched: ReadonlySet<string> = new Set(),
  serverNames: Readonly<Record<string, string>> = {},
): StartupView {
  const { total } = latest;
  const deny = new Set(settings.deny);
  const rows = new Map<StartupGroup, StartupRow[]>();
  const add = (group: StartupGroup, row: StartupRow) => rows.set(group, [...(rows.get(group) ?? []), row]);
  const measured = new Set<string>();

  for (const layer of latest.layers) {
    // A server known by an opaque id reads the name learned from any measured session, not only this one.
    const named = layer.kind === 'tool-server' || layer.kind === 'mcp-instructions' ? serverNames[layer.label] : undefined;
    const row: StartupRow = { key: layer.id, kind: layer.kind, label: named ?? layer.label, tokens: layer.tokens, percent: percentOf(layer.tokens, total) };
    if (layer.path) row.path = layer.path;
    if (layer.conflicts?.length) row.conflicts = layer.conflicts;
    if (layer.deny) {
      measured.add(layer.deny);
      row.deny = layer.deny;
      row.on = !deny.has(layer.deny);
      row.nextSession = !row.on;
    }
    if (layer.kind === 'skills') row.skills = skillRows(layer.items ?? [], settings.skillOverrides);
    if (layer.kind === 'builtin-tools' && layer.items) {
      row.tools = toolRows(layer.items, deny);
      for (const t of row.tools) if (t.deny) measured.add(t.deny);
    }
    add(layer.group, row);
  }

  const unmeasured = [...new Set([...settings.deny, ...touched])].filter((rule) => SWITCH_RULE.test(rule) && !measured.has(rule));
  for (const rule of unmeasured) {
    const on = !deny.has(rule);
    add('tools', { key: `deny:${rule}`, kind: 'switched', label: ruleLabel(rule, serverNames), tokens: null, percent: null, deny: rule, on, nextSession: true });
  }

  const groups = STARTUP_GROUPS.flatMap((group) => {
    const list = rows.get(group);
    if (!list) return [];
    const tokens = list.reduce((sum, r) => sum + (r.tokens ?? 0), 0);
    return [{ group, tokens, percent: percentOf(tokens, total), rows: [...list].sort(byWeight) }];
  });
  return { total, estimated: latest.estimated, groups };
}

/** The settings in an answer: bare (the GET answer's `settings`) or wrapped (the switch route's `{ ok, changed, backup, settings }`). */
export function settingsFrom(body: unknown): HarnessStartupSettings | null {
  const raw = body && typeof body === 'object' && 'settings' in body ? (body as { settings: unknown }).settings : body;
  if (!raw || typeof raw !== 'object') return null;
  const { deny, skillOverrides } = raw as Partial<HarnessStartupSettings>;
  if (!Array.isArray(deny) || !skillOverrides || typeof skillOverrides !== 'object') return null;
  return { deny, skillOverrides };
}
