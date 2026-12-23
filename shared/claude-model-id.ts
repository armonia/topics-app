/**
 * Claude model ids read as family + version, so tables keyed by id can follow
 * a release they have no row for yet.
 *
 * WHY. Every table here (prices, context windows) used to match by substring,
 * longest key first. That works until Anthropic ships a minor version: on
 * 21/12/2026 `claude-opus-5-6` matched the `claude-opus-5` row (Opus 5.0,
 * $5/$25, 200k) instead of the Opus 5.5 row it actually resembles ($4/$20, 1M).
 * The newest row of the same family is the right guess for a newer id; an
 * older one is the wrong one.
 */

export type ClaudeFamily = "opus" | "sonnet" | "haiku" | "fable" | "mythos";

export interface ClaudeModelId {
  family: ClaudeFamily;
  major: number;
  minor: number;
  /** Version as one comparable number: 5.6 → 506. */
  rank: number;
}

const ID_RE = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/;

/**
 * Parses `claude-opus-5-6`, `claude-opus-5-6[1m]`, `claude-haiku-4-5-20251001`,
 * `claude-opus-5`. Anything else (gateways, `claude-3-7-sonnet`, other vendors)
 * is null: callers keep their old matching for those.
 */
export function parseClaudeModelId(id: string): ClaudeModelId | null {
  const bare = id.trim().toLowerCase().replace(/\[[^\]]*\]\s*$/, "");
  const m = ID_RE.exec(bare);
  if (!m) return null;
  const major = Number(m[2]);
  const minor = m[3] === undefined ? 0 : Number(m[3]);
  return { family: m[1] as ClaudeFamily, major, minor, rank: major * 100 + minor };
}

/** The key of `keys` naming the newest version of `family`, or null. */
export function newestKeyOfFamily(family: ClaudeFamily, keys: Iterable<string>): string | null {
  let best: { key: string; rank: number } | null = null;
  for (const key of keys) {
    const parsed = parseClaudeModelId(key);
    if (!parsed || parsed.family !== family) continue;
    if (!best || parsed.rank > best.rank) best = { key, rank: parsed.rank };
  }
  return best?.key ?? null;
}

/**
 * The row to use for a Claude id NEWER than every row of its family: the newest
 * row of that family. Null when the id is not a Claude id, has a row of its
 * own, or is older than the newest row (the caller's own matching knows those).
 */
export function newerThanTableKey(id: string, keys: readonly string[]): string | null {
  const parsed = parseClaudeModelId(id);
  if (!parsed) return null;
  const newest = newestKeyOfFamily(parsed.family, keys);
  if (!newest) return null;
  const newestRank = parseClaudeModelId(newest)!.rank;
  return parsed.rank > newestRank ? newest : null;
}

const warned = new Set<string>();

/** One line per id and process: a guessed row must be visible, not silent. */
export function warnGuessedRow(what: string, id: string, row: string): void {
  const key = `${what}:${id}`;
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[models] ${id}: no ${what} row yet, using ${row} (newest of the same family)`);
}

/**
 * The newest TESTED id of each family, and the one place a default names a
 * version. Every built-in default (the engine's model, the cloud node's, the
 * sub-agents' aliases, the services that pin a tier) reads it, so a release is
 * one edit here instead of a hunt for `5-5` across the tree. The native
 * engine's catalog does not wait for it: it reads `/v1/models` and admits a
 * newer release on its own (`server/providers/native/live-models.ts`), and the
 * aliases `opus`/`sonnet`/`haiku`/`fable` resolve there to the newest served.
 * Each id here was probed with a 1-token request on the OAuth endpoint.
 */
export const CLAUDE_NEWEST = {
  opus: "claude-opus-5-6",
  sonnet: "claude-sonnet-5-6",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
} as const;
