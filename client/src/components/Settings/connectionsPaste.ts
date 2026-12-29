/**
 * «Paste a list» of the Access form: reads the pasted text and says, entry by
 * entry, what can be added and why the rest cannot. Pure: nothing is sent here.
 */
import type { connectionsApi } from '../../lib/api';

export type NewConnection = Parameters<typeof connectionsApi.add>[0];

export type PasteProblem = 'entry' | 'name' | 'check' | 'renew' | 'kind' | 'site' | 'duplicate';

export interface PasteEntry {
  /** As pasted, so what is not added can go back into the field. */
  raw: unknown;
  /** 1-based position, what names an entry that has no name. */
  position: number;
  name: string;
  /** Set exactly when `problem` is null. */
  body: NewConnection | null;
  problem: PasteProblem | null;
}

const KINDS: NewConnection['kind'][] = ['cli-token', 'browser-session', 'oauth'];

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The same rule as the server: a non-empty list of non-empty words. */
const command = (v: unknown): string[] | null =>
  Array.isArray(v) && v.length > 0 && v.every((w) => typeof w === 'string' && w.length > 0) ? (v as string[]) : null;

const sameName = (name: string): string => name.trim().toLocaleLowerCase();

/** `null` when the text is not a readable list at all. */
export function readPastedList(source: string, existingNames: string[]): PasteEntry[] | null {
  let list: unknown;
  try { list = JSON.parse(source); } catch { return null; }
  if (!Array.isArray(list)) return null;
  const taken = new Set(existingNames.map(sameName));
  return list.map((raw: unknown, i): PasteEntry => {
    const position = i + 1;
    const bad = (problem: PasteProblem, name = ''): PasteEntry => ({ raw, position, name, body: null, problem });
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('entry');
    const row = raw as Record<string, unknown>;
    const name = text(row.name);
    if (!name) return bad('name');
    if (taken.has(sameName(name))) return bad('duplicate', name);
    const checkCommand = command(row.checkCommand);
    if (!checkCommand) return bad('check', name);
    const renewCommand = command(row.renewCommand);
    if (!renewCommand) return bad('renew', name);
    // An absent kind is a token, as on the server; a mistyped one is said, not guessed.
    const kind = row.kind === undefined ? 'cli-token' : KINDS.find((k) => k === row.kind);
    if (!kind) return bad('kind', name);
    const site = text(row.site);
    if (kind === 'browser-session' && !site) return bad('site', name);
    taken.add(sameName(name));
    const account = text(row.account);
    const usedBy = text(row.usedBy);
    const body: NewConnection = {
      name, kind, checkCommand, renewCommand,
      ...(kind === 'browser-session' ? { site } : {}),
      ...(account ? { account } : {}),
      ...(usedBy ? { usedBy } : {}),
    };
    return { raw, position, name, body, problem: null };
  });
}
