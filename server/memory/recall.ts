/** CTX-MEM-01: recall during a turn goes through one door, over the `source` stores only. */
import { roleOf, type MemoryRolesConfig } from "./roles";
import { searchStores, type MemorySearchResult, type MemoryStore } from "./stores";

export const RECALL_MAX_CHARS = 4000;

/** Matching cards of source stores, cut so the joined snippets never pass `maxChars`. */
export function recall(stores: MemoryStore[], config: MemoryRolesConfig, query: string, maxChars = RECALL_MAX_CHARS): MemorySearchResult[] {
  const sources = stores.filter((s) => roleOf(s, config) === "source");
  const out: MemorySearchResult[] = [];
  let used = 0;
  for (const hit of searchStores(sources, query)) {
    const cost = hit.name.length + hit.snippet.length;
    if (used + cost > maxChars) break;
    used += cost;
    out.push(hit);
  }
  return out;
}
