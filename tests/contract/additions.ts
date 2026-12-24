/**
 * What an answer has more than its recorded one.
 *
 * A pull request that adds a field to an answer of Bun breaks no client, and failing it threw merge
 * groups away: #5160 (24/12) added three settings and lost its place with every other check green.
 * With several such pull requests in flight, one golden file for all is also a conflict each time.
 * So against Bun an ADDED key is reported, not failed. A key gone, a changed value, status or header
 * still fails; so does an added key when the server under test is not Bun, or with
 * `TOPICS_CONTRACT_STRICT=1`: a port has to give exactly what was recorded.
 */
import type { Case } from "./cases";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** `got` without the keys `want` does not have; each one is named in `added`. */
export function dropAdditions(got: unknown, want: unknown, added: string[], at = ""): unknown {
  if (isObject(got) && isObject(want)) {
    const out: Json = {};
    for (const [key, value] of Object.entries(got)) {
      if (key in want) out[key] = dropAdditions(value, want[key], added, `${at}.${key}`);
      else added.push(`${at}.${key}`);
    }
    return out;
  }
  if (Array.isArray(got) && Array.isArray(want) && got.length === want.length) return got.map((v, i) => dropAdditions(v, want[i], added, `${at}[${i}]`));
  return got;
}

/** One recorded answer. Only the body may grow: a new header or another status is a change. */
export function withoutAdditions(got: unknown, want: unknown, match: Case["match"], added: string[]): unknown {
  if (!isObject(got) || !isObject(want)) return got;
  // `keys` records the body as the sorted list of its keys.
  if (match === "keys" && Array.isArray(got.body) && Array.isArray(want.body)) {
    const known = new Set(want.body);
    for (const key of got.body) if (!known.has(key)) added.push(`.${String(key)}`);
    return { ...got, body: got.body.filter((key) => known.has(key)) };
  }
  return { ...got, body: dropAdditions(got.body, want.body, added) };
}
