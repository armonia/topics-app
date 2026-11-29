/**
 * Un id di requisito definito due volte in un file spec fuso: quale occorrenza
 * è di `main` (non si tocca mai) e a quale numero libero rinumerare quella
 * del ramo.
 *
 * Stesso bug delle migration (`shared/migration-numbers.ts`), sul lato specs:
 * due card in parallelo scrivono un nuovo requisito con il "prossimo id
 * libero", quindi con lo stesso id. Il merge testuale è pulito (i due blocchi
 * non si toccano), e il cancello che se ne accorge (`check-spec-coverage.ts`
 * R6) corre solo in CI, 15-20 minuti dopo. Qui si decide la stessa domanda
 * SUBITO, nel realign: quale delle due definizioni è nuova sul ramo.
 *
 * Deve leggere la STESSA intestazione che legge il cancello
 * (`REQUIREMENT_HEADING` in `scripts/check-spec-coverage.ts`): una copia
 * divergente rinumererebbe secondo una regola diversa da quella che misura.
 */

/** `### Requirement: CAP-nn — title`. Shared verbatim with `scripts/check-spec-coverage.ts`. */
export const REQUIREMENT_HEADING = /^###\s+Requirement:\s*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+[a-z]?)\s*[—–-]*\s*(.*)$/gm; // allow-emdash: matches the dash headings already use, not prose

export interface RequirementOccurrence {
  id: string;
  title: string;
  /** Offset of the id capture group within the text, for an in-place rewrite. */
  idStart: number;
  idEnd: number;
  /** The exact heading line, trimmed, used to tell a branch's own occurrence from main's. */
  headingLine: string;
}

/** Every `### Requirement:` heading found in `text`, in order. */
export function readHeadings(text: string): RequirementOccurrence[] {
  const out: RequirementOccurrence[] = [];
  for (const m of text.matchAll(REQUIREMENT_HEADING)) {
    const idStart = m.index! + m[0].indexOf(m[1]!);
    out.push({ id: m[1]!, title: (m[2] ?? "").trim(), idStart, idEnd: idStart + m[1]!.length, headingLine: m[0].trim() });
  }
  return out;
}

/** Everything before the trailing `-digits[letter]`: what a renumbering must stay inside. */
function idPrefix(id: string): string {
  return id.replace(/-\d+[a-z]?$/, "");
}

function idDigits(id: string): string {
  return id.match(/-(\d+)[a-z]?$/)?.[1] ?? "0";
}

/** First free number for `prefix` among `ids`, formatted with the same zero-padding as `sampleDigits` when it still fits. */
export function nextFreeId(ids: string[], prefix: string, sampleDigits: string): string {
  let max = 0;
  for (const id of ids) if (idPrefix(id) === prefix) max = Math.max(max, Number.parseInt(idDigits(id), 10));
  const next = max + 1;
  const padded = String(next).padStart(sampleDigits.length, "0");
  return `${prefix}-${padded.length <= sampleDigits.length ? padded : String(next)}`;
}

export type DuplicatePlan =
  | { kind: "renumber"; id: string; newId: string; branchOccurrence: RequirementOccurrence }
  | { kind: "ambiguous"; id: string; freeId: string };

export function isRenumberPlan(p: DuplicatePlan): p is Extract<DuplicatePlan, { kind: "renumber" }> {
  return p.kind === "renumber";
}

export function isAmbiguousPlan(p: DuplicatePlan): p is Extract<DuplicatePlan, { kind: "ambiguous" }> {
  return p.kind === "ambiguous";
}

/**
 * For one merged spec file, the id defined more than once and what to do about
 * it: `mainText` is that same file as it reads on `main` right now (`null` =
 * the file does not exist there, which can only mean both occurrences are the
 * branch's own and is therefore ambiguous by itself).
 *
 * Picks the occurrence to renumber by an exact match of its heading line
 * against `mainText`: the occurrence whose heading line is NOT found there is
 * the branch's new one. Anything else (zero matches, more than one match, no
 * `mainText`) is ambiguous on purpose — renumbering the wrong occurrence would
 * erase main's requirement, and that is worse than asking the agent.
 */
export function planDuplicateIds(mergedText: string, mainText: string | null): DuplicatePlan[] {
  const merged = readHeadings(mergedText);
  const allIds = merged.map((h) => h.id);
  const byId = new Map<string, RequirementOccurrence[]>();
  for (const h of merged) byId.set(h.id, [...(byId.get(h.id) ?? []), h]);

  const mainLines = mainText === null ? null : new Set(readHeadings(mainText).map((h) => h.headingLine));

  const plans: DuplicatePlan[] = [];
  for (const [id, occs] of byId) {
    if (occs.length < 2) continue;
    const freeId = nextFreeId(allIds, idPrefix(id), idDigits(id));
    if (!mainLines) { plans.push({ kind: "ambiguous", id, freeId }); continue; }
    const notOnMain = occs.filter((o) => !mainLines.has(o.headingLine));
    if (notOnMain.length !== 1) { plans.push({ kind: "ambiguous", id, freeId }); continue; }
    plans.push({ kind: "renumber", id, newId: freeId, branchOccurrence: notOnMain[0]! });
  }
  return plans;
}

/** Rewrite one occurrence's id in place, leaving every other byte (including other occurrences of the same id) untouched. */
export function applyRenumber(text: string, occurrence: RequirementOccurrence, newId: string): string {
  return text.slice(0, occurrence.idStart) + newId + text.slice(occurrence.idEnd);
}

/**
 * Whole-word replace of `oldId` with `newId`, for `@covers`, Playwright
 * annotations and comments in files the branch itself touched — but only on
 * the lines the BRANCH owns (`ownedLines`, 1-indexed positions in `text`,
 * from `git blame`: see `branchOwnedLines` in `task-automerge.ts`). A file two
 * branches both touch can carry the same id in a line of MAIN's own, even an
 * IDENTICAL line (same comment text, added independently by both sides): a
 * blind text match would rename main's copy too, by position it will not.
 */
export function rewriteIdReferences(text: string, oldId: string, newId: string, ownedLines: ReadonlySet<number>): string {
  if (ownedLines.size === 0) return text;
  const escaped = oldId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${escaped}\\b`, "g");
  return text.split("\n").map((line, i) => (ownedLines.has(i + 1) ? line.replace(re, newId) : line)).join("\n");
}
