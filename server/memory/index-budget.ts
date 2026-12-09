/** CTX-MEM-03: an index a harness loads whole and truncates is a problem well before the cut. */
import { MEMORY_INDEX_MAX_CHARS, MEMORY_INDEX_MAX_LINES } from "../lib/native-parity";
import type { MemoryStore } from "./stores";

/** Share of the truncation limit above which an index is a Health problem. */
export const INDEX_BUDGET_WARN_RATIO = 0.6;

/** The larger of the two shares (characters, lines) of the limit, as a whole percent; null when the store has no index. */
export function indexUsagePercent(store: Pick<MemoryStore, "index">): number | null {
  if (!store.index) return null;
  const byChars = store.index.chars / MEMORY_INDEX_MAX_CHARS;
  const byLines = store.index.lines / MEMORY_INDEX_MAX_LINES;
  return Math.round(Math.max(byChars, byLines) * 100);
}

/** True above 60% of either limit. Exact comparison, not the rounded percent. */
export function indexNearLimit(store: Pick<MemoryStore, "index">): boolean {
  if (!store.index) return false;
  return (
    store.index.chars > MEMORY_INDEX_MAX_CHARS * INDEX_BUDGET_WARN_RATIO ||
    store.index.lines > MEMORY_INDEX_MAX_LINES * INDEX_BUDGET_WARN_RATIO
  );
}
