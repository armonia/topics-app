/**
 * The vocabulary of `shell-reading.ts`: what an ACT is, how much each kind
 * weighs, and how a path, a list of files or a pattern is read out.
 */

/** `key` is a `doing.*` entry of the client's catalogues, `what` its object as it should be read. */
export interface Act { key: string; what?: string; where?: string }
export interface Weighed extends Act { weight: number; host?: string }

/** The act that counts wins: publishing over testing, testing over editing, editing over reading. */
export const WEIGHT = {
  nothing: 0, wait: 8, list: 15, read: 30, gitRead: 34, search: 40, remoteRead: 46, query: 50, request: 52,
  run: 60, process: 62, install: 68, edit: 72, media: 74, test: 84, commit: 88, publish: 96,
} as const;

export const NONE: Weighed = { key: 'none', weight: WEIGHT.nothing };

const MAX_WHAT = 48;
export function short(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > MAX_WHAT ? `${one.slice(0, MAX_WHAT - 1)}…` : one;
}

export const isFlag = (w: string): boolean => w.startsWith('-') && w.length > 1;
/** A word the shell would still compute cannot be read out. */
export const opaque = (w: string): boolean => /[$`*{]/.test(w) || w.includes('\u0001');
export const looksLikePath = (w: string): boolean => /[/.]/.test(w) && !/^\d+(\.\d+)*$/.test(w) && !/^https?:/.test(w);

/** `client/src/components/Chat/GoalBar.tsx` reads `GoalBar.tsx`: the name is what tells two files apart. */
export function fileName(path: string): string {
  const clean = path.replace(/[\\/]+$/, '');
  return clean.slice(Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\')) + 1) || path;
}

/** A folder by its last name, or the last two when the last says nothing by itself (`client/src`). */
export function folderName(path: string): string | undefined {
  const parts = path.split('/').filter((p) => p && !/^(\.|\.\.|~)$/.test(p));
  while (parts.length && opaque(parts[parts.length - 1]!)) parts.pop();
  const last = parts.pop();
  if (!last) return undefined;
  const parent = parts.pop();
  return short(parent && !opaque(parent) && /^(src|lib|app|dist|docs|tests?)$/.test(last) ? `${parent}/${last}` : last);
}

/** The act on some files: the one by name, the first when there are more, or none that can be read. */
export function onFiles(key: string, words: readonly string[], weight: number): Weighed {
  const files = words.filter((w) => !isFlag(w) && !opaque(w) && w !== '.' && !w.startsWith('/dev/'));
  if (!files.length) return { key: `${key}Some`, weight };
  const what = short(fileName(files[0]!));
  if (files.length === 1) return { key, what, weight };
  return { key: `${key}More`, what, weight };
}

/** An act that names its object when it can be read, and has a key of its own (`…Some`) when it cannot. */
export function named(key: string, what: string | undefined, weight: number): Weighed {
  return what && !opaque(what.slice(0, 2)) ? { key, what: short(what), weight } : { key: `${key}Some`, weight };
}

export const valued = (flags: string): ReadonlySet<string> => new Set(flags.split(' '));
const NO_VALUES: ReadonlySet<string> = new Set();

/** The operands of a program: its words, without the flags and the values the flags take. */
export function operands(words: readonly string[], takesValue: ReadonlySet<string> = NO_VALUES): string[] {
  const out: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === '--') { out.push(...words.slice(i + 1)); break; }
    if (takesValue.has(w)) i++;
    else if (!isFlag(w) && w !== '-') out.push(w);
  }
  return out;
}

export function flagValue(words: readonly string[], ...flags: string[]): string | undefined {
  for (let i = 1; i < words.length; i++) {
    if (flags.includes(words[i]!)) return words[i + 1];
    const long = flags.find((f) => f.startsWith('--') && words[i]!.startsWith(`${f}=`));
    if (long) return words[i]!.slice(long.length + 1);
  }
  return undefined;
}

/** `foo\|bar\(` reads `foo, bar`: the words looked for, without the escapes that carry them. */
export function readablePattern(pattern: string): string {
  const parts = pattern.split(/\\?\|/)
    .map((p) => p.replace(/\\[bswdB][*+?]?|[\^$]/g, ' ').replace(/\\(.)/g, '$1').replace(/`/g, '').replace(/\.\*|\.\+|\[[^\]]*\][+*?]?|[()?+*]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((p) => /[\p{L}\p{N}<>=#]/u.test(p));
  if (!parts.length) return '';
  return parts.length > 2 ? `${parts[0]}, ${parts[1]}…` : parts.join(', ');
}

export function strongest(acts: readonly Weighed[]): Weighed {
  let best = NONE;
  // Between two acts of the same weight, the one that can name its object says more.
  for (const act of acts) if (act.weight > best.weight || (act.weight === best.weight && !best.what && act.what)) best = act;
  return best;
}
