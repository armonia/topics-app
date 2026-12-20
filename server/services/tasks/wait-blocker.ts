import type { Database } from "bun:sqlite";

const ID = "[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?";
const ID_G = new RegExp(`\\b${ID}\\b`, "gi");

/** A wait verb that takes the card as its object: "aspetta la card X", "in attesa che la card X", "waiting for card X". */
const WAIT_HEAD = String.raw`(?:in\s+attesa(?:\s+(?:di|che))?\s*:?|attesa\s*:|aspett\w*|attend\w*|wait(?:ing)?(?:\s+for)?)\s+(?:che\s+|that\s+)?(?:la\s+|the\s+)?card\s+(${ID})\b`;
/** What may follow the card in a wait that is ONLY that card: an aside in parentheses, then "is on main"-like words. */
const WAIT_TAIL = String.raw`(?:\s*\(([^)]*)\))?(?:\s+(?:sia(?:\s+stata)?|venga|è|sarà|is|gets)?\s*(?:su\s+main|in\s+main|on\s+main|unita(?:\s+su\s+main)?|chiusa|in\s+done|done|mergiata(?:\s+su\s+main)?|completata|finita|consegnata|closed|merged|landed))?\s*[.;]?\s*$`;
const WAIT_BLOCK_RE = new RegExp(`(?:^|[.;:]\\s+)\\s*${WAIT_HEAD}`, "i");
const WAIT_PURE_RE = new RegExp(`^\\s*${WAIT_HEAD}${WAIT_TAIL}`, "i");
/** A duration ("48 ore", "2 days") or a connective in the aside means a second condition. */
const DURATION = /(?<![\w.])\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|hours?|ore|ora|d|days?|giorni|giorno|gg|min|mins|minutes?|minuti|settimane|settimana|weeks?|w)(?![\w])/i;
const CONNECTIVE = /\b(?:e|poi|dopo|quando|and|then|after|when|once)\b|\+/i;

/**
 * What a free-text wait says about a card. `ref` is set only when the wait takes ONE card as the object of
 * a wait verb ("aspetta la card X"); a card that is merely cited ("consegna pronta (card X aperta)") or one of
 * several ("aspetta le figlie X, Y") is none. `pure` is set only when the whole wait is that card closing:
 * anything else after it ("... e l'accesso al pc", "... a 48 ore") is a second condition.
 */
export function parseCardWait(text: string): { ref: string; pure: boolean } | null {
  const m = WAIT_BLOCK_RE.exec(text);
  if (!m) return null;
  const ref = m[1].toLowerCase();
  const ids = new Set((text.match(ID_G) ?? []).map((x) => x.toLowerCase()));
  if (ids.size !== 1) return { ref, pure: false };
  const p = WAIT_PURE_RE.exec(text);
  if (!p) return { ref, pure: false };
  const aside = p[2] ?? "";
  return { ref, pure: !DURATION.test(aside) && !CONNECTIVE.test(aside) };
}

/**
 * The card a free-text wait names ("wait for card 978bcf9b"): a full id or its 8-char prefix, only if it
 * is a live, open card of the same project that is not blocked by the waiter (no two-card loop).
 */
export function namedWaitBlocker(db: Database, text: string, waiterId: string): string | null {
  const waiter = db.prepare("SELECT project_id FROM tasks WHERE id = ?").get(waiterId) as { project_id: string | null } | null;
  if (!waiter) return null;
  const parsed = parseCardWait(text);
  if (!parsed) return null;
  const ref = parsed.ref;
  const hit = (ref.length === 8
    ? db.prepare("SELECT * FROM tasks WHERE id LIKE ? || '%' AND id != ? LIMIT 2").all(ref, waiterId)
    : db.prepare("SELECT * FROM tasks WHERE id = ? AND id != ?").all(ref, waiterId)) as Array<Record<string, unknown>>;
  if (hit.length !== 1) return null;
  const b = hit[0];
  if (b.project_id !== waiter.project_id || b.archived === 1 || b.status === "done" || b.blocked_by_task_id === waiterId) return null;
  return b.id as string;
}

/**
 * The block closed: a card that waited on it by words is released with it (the block itself clears by
 * `isDispatchBlocked`, the wait would otherwise sit out its window). Mail waits keep their own wake, and any
 * wait that is not purely "that card closes" keeps its window: only its first condition is met.
 */
export function releaseWaitsOnBlocker(db: Database, blockerId: string, ts: string): void {
  const rows = db.prepare(
    `SELECT id, wait_reason FROM tasks
      WHERE blocked_by_task_id = ? AND status = 'todo' AND archived = 0
        AND wait_reason IS NOT NULL AND wait_reason NOT LIKE 'mail-wait:%'`,
  ).all(blockerId) as Array<{ id: string; wait_reason: string }>;
  const release = db.prepare(
    `UPDATE tasks SET wait_reason = NULL, wait_since = NULL, wait_streak = 0, dispatch_deferred_until = NULL,
        dispatch_state = 'queued', dispatch_error = NULL, updated_at = ? WHERE id = ?`,
  );
  for (const r of rows) {
    const w = parseCardWait(r.wait_reason);
    if (w?.pure && blockerId.startsWith(w.ref)) release.run(ts, r.id);
  }
}

/** A wait that names a card IS a block on that card; the text stays as the note. */
export function applyNamedWaitBlocker(db: Database, waiterId: string, text: string): void {
  const row = db.prepare("SELECT blocked_by_task_id FROM tasks WHERE id = ?").get(waiterId) as { blocked_by_task_id: string | null } | null;
  if (!row || row.blocked_by_task_id) return;
  const named = namedWaitBlocker(db, text, waiterId);
  if (named) db.prepare("UPDATE tasks SET blocked_by_task_id = ? WHERE id = ?").run(named, waiterId);
}
