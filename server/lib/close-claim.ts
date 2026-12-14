/**
 * Close-claim check: a final report that says "you can close it" while the same text names
 * something still open (not verified, still waiting, blocked on) is refused. Pure text logic,
 * used by the turn-end hook of harnesses without a native equivalent (jcode).
 */
const CLOSE =
  /(?<!non )\b(puoi|potete|si può) chiuder(la|le|e la sessione)\b|(?<!not )\byou can close (it|this|the session)\b/i;
const QUOTED = /«[^»\n]*»|“[^”\n]*”|"[^"\n]*"|`[^`\n]*`/g;
const NOT_CLOSED = /\bnon chiuderla\b|\bdon'?t close (it|this|the session)\b/i;
const OPEN =
  /\bnon (ancora )?(provat|verificat|testat|finit|chius|atterrat|mergiat)[oaie]\b|\bancora (apert|in corso|da)\w*|\b(apert|bloccat)[oaie]\s*:|\bbloccat[oaie] (su|da|in attesa)\b|\brest(a|ano) (da|apert)\w*|\bda fare\b|\bin sospeso\b|\bmanca(no)? ancora\b|\bin attesa\b|\baspett(a|ano)\b|\bnot (yet )?(tested|verified|done|landed|merged)\b|\bstill (open|waiting)\b|\bblocked on\b|\bwaiting (for|on)\b/i;
const NEGATED = /\b(niente|nulla|nessun\w*|no|nothing)\b[^.\n]{0,12}$/i;

/** The open items a close claim contradicts, or [] when the text is not a close claim or is clean. */
export function closeClaimConflicts(text: string): string[] {
  const verdict = text.replace(QUOTED, "");
  if (NOT_CLOSED.test(verdict) || !CLOSE.test(verdict)) return [];
  const found: string[] = [];
  for (const m of text.matchAll(new RegExp(OPEN.source, "gi"))) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
    if (!NEGATED.test(before)) found.push(m[0]);
  }
  const lines = verdict.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.at(-1)?.replace(/[*_ ]+$/, "").endsWith("?")) found.push("a question left at the end");
  return [...new Set(found.map((f) => f.trim()))];
}
