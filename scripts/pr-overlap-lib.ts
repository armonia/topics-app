// Pure logic shared by the PR overlap guard (pr-overlap.ts) and the
// requirement id check (check-req-ids.ts). No IO here, so the tests are cheap.

export const REQ_HEADING = /^### Requirement:\s*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+)\b/;
export const COMMENT_MARKER = "<!-- pr-overlap -->";

export type PrFile = { filename: string; patch?: string };
export type PrInfo = { number: number; title: string; files: PrFile[] };
export type Overlap = { number: number; title: string; files: string[]; capabilities: string[]; reqIds: string[] };

/** Requirement ids a PR introduces: `### Requirement: ID` lines added by its diff. */
export function addedReqIds(files: PrFile[]): string[] {
  const ids = new Set<string>();
  for (const f of files) {
    if (!f.filename.startsWith("openspec/") || !f.patch) continue;
    for (const line of f.patch.split("\n")) {
      if (!line.startsWith("+") || line.startsWith("+++")) continue;
      const m = REQ_HEADING.exec(line.slice(1));
      if (m) ids.add(m[1]);
    }
  }
  return [...ids].sort();
}

/** OpenSpec capabilities a PR touches, from specs/<cap>/ paths (main or change deltas). */
export function capabilities(files: PrFile[]): string[] {
  const caps = new Set<string>();
  for (const f of files) {
    const m = /^openspec\/(?:changes\/(?:archive\/)?[^/]+\/)?specs\/([^/]+)\//.exec(f.filename);
    if (m) caps.add(m[1]);
  }
  return [...caps].sort();
}

// Files every PR may touch without stepping on anyone: lockfiles and the changelog
// are regenerated, so flagging them would drown the real signal.
const NOISE = [/^bun\.lockb?$/, /^package-lock\.json$/, /^CHANGELOG\.md$/, /^changelog\//];

export function findOverlaps(me: PrInfo, others: PrInfo[]): Overlap[] {
  const myFiles = new Set(me.files.map((f) => f.filename).filter((n) => !NOISE.some((r) => r.test(n))));
  const myCaps = new Set(capabilities(me.files));
  const myIds = new Set(addedReqIds(me.files));
  const out: Overlap[] = [];
  for (const o of others) {
    if (o.number === me.number) continue;
    const files = o.files.map((f) => f.filename).filter((n) => myFiles.has(n)).sort();
    const caps = capabilities(o.files).filter((c) => myCaps.has(c));
    const reqIds = addedReqIds(o.files).filter((id) => myIds.has(id));
    if (files.length || caps.length || reqIds.length) out.push({ number: o.number, title: o.title, files, capabilities: caps, reqIds });
  }
  return out.sort((a, b) => a.number - b.number);
}

export function renderComment(overlaps: Overlap[]): string {
  if (overlaps.length === 0) return `${COMMENT_MARKER}\nNessuna altra PR aperta tocca gli stessi file, capability o id di requisito.`;
  const lines = [COMMENT_MARKER, `**Sovrapposizione con ${overlaps.length} PR aperte.** Chi atterra per secondo dovrà rifare rebase e CI: meglio in fila o sulla stessa PR.`, ""];
  for (const o of overlaps) {
    const parts: string[] = [];
    if (o.reqIds.length) parts.push(`**stesso id di requisito ${o.reqIds.join(", ")} (bloccante)**`);
    if (o.capabilities.length) parts.push(`capability ${o.capabilities.join(", ")}`);
    if (o.files.length) parts.push(`file ${o.files.slice(0, 8).map((f) => `\`${f}\``).join(", ")}${o.files.length > 8 ? ` e altri ${o.files.length - 8}` : ""}`);
    lines.push(`- #${o.number} ${o.title}: ${parts.join(" · ")}`);
  }
  return lines.join("\n");
}

type SpecDoc = { path: string; text: string };

/**
 * Requirement ids must be unique. Red when: an id is defined twice in the main
 * specs, or a change ADDs an id that main already has or another change also ADDs.
 */
export function reqIdCollisions(mainSpecs: SpecDoc[], changeSpecs: SpecDoc[]): string[] {
  const errors: string[] = [];
  const mainIds = new Map<string, string>();
  for (const d of mainSpecs) {
    for (const id of headingIds(d.text)) {
      const prev = mainIds.get(id);
      if (prev) errors.push(`${id} definito due volte: ${prev} e ${d.path}`);
      else mainIds.set(id, d.path);
    }
  }
  const added = new Map<string, string>();
  for (const d of changeSpecs) {
    for (const id of headingIds(addedSection(d.text))) {
      if (mainIds.has(id)) errors.push(`${id} aggiunto da ${d.path} ma esiste già in ${mainIds.get(id)}`);
      const prev = added.get(id);
      if (prev && prev !== d.path) errors.push(`${id} aggiunto sia da ${prev} sia da ${d.path}`);
      else added.set(id, d.path);
    }
  }
  return errors;
}

function headingIds(text: string): string[] {
  return text.split("\n").map((l) => REQ_HEADING.exec(l)?.[1]).filter((x): x is string => !!x);
}

/** Only the `## ADDED Requirements` part of a delta spec. */
function addedSection(text: string): string {
  const out: string[] = [];
  let inAdded = false;
  for (const line of text.split("\n")) {
    if (/^## /.test(line)) inAdded = /^## ADDED\b/i.test(line);
    else if (inAdded) out.push(line);
  }
  return out.join("\n");
}
