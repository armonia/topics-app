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

/**
 * What a card waits for, and the chain around it, only the Rust server computes (it reads the
 * several blockers of a card; Bun keeps the first). Declared here, so a port answering these
 * beyond the recording passes, and any other added field still fails.
 */
export const RUST_ONLY = new Set(["waitsOn", "blockers", "blocking"]);

/** `got` without the Rust-only fields the recording does not have. */
export function withoutRustOnly(got: unknown, want: unknown): unknown {
  if (Array.isArray(got)) {
    // The body of a `keys` case is the sorted list of its keys.
    const listed = Array.isArray(want) ? want : [];
    const kept = got.filter((v) => !(typeof v === "string" && RUST_ONLY.has(v) && !listed.includes(v)));
    return kept.map((v, i) => withoutRustOnly(v, listed[i]));
  }
  if (!isObject(got) || !isObject(want)) return got;
  return Object.fromEntries(
    Object.entries(got)
      .filter(([key]) => key in want || !RUST_ONLY.has(key))
      .map(([key, value]) => [key, withoutRustOnly(value, want[key])]),
  );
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
