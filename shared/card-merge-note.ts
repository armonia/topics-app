/**
 * Where an archived card's work went. A merge writes this receipt on the card it
 * absorbs (`server/services/tasks/land.ts`); the card tools read it back, since
 * the board keeps no column for it.
 */
export function mergedIntoNote(survivorShortId: string, survivorTitle: string): string {
  return `Fusa nella card ${survivorShortId}, «${survivorTitle}».`; // allow-italian: line shown on the board
}

const MERGED_INTO = /^Fusa nella card ([0-9a-f-]{8}), «([\s\S]*)»\.$/; // allow-italian: the note above, read back

interface NoteRow { kind?: string; content?: string }

/** The survivor a card was merged into, from its thread. Null when it never was. */
export function mergedIntoOf(comments: readonly NoteRow[] | undefined): { id: string; title: string } | null {
  for (let i = (comments?.length ?? 0) - 1; i >= 0; i--) {
    const c = comments![i]!;
    const hit = c.kind === "review-note" ? MERGED_INTO.exec(c.content ?? "") : null;
    if (hit) return { id: hit[1]!, title: hit[2]! };
  }
  return null;
}

/** One sentence that says a card is archived, and where it was merged when it was. */
export function archivedSentence(comments: readonly NoteRow[] | undefined): string {
  const into = mergedIntoOf(comments);
  return into ? `archived, merged into card ${into.id} «${into.title}»` : "archived";
}
