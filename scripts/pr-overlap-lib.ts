// Pure logic shared by the PR overlap guard (pr-overlap.ts) and the
// requirement id check (check-req-ids.ts). No IO here, so the tests are cheap.

export const REQ_HEADING = /^### Requirement:\s*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+)\b/;
export const COMMENT_MARKER = "<!-- pr-overlap -->";

export type OverlapConfig = {
  label: string;
  /** Label for weak overlaps only (same area, different files): never together with `label`. */
  weakLabel: string;
  statusContext: string;
  texts: Record<"none" | "header" | "weakHeader" | "strongTag" | "weakTag" | "blocking" | "areas" | "weak" | "statusOk" | "statusClash", string>;
  noise: RegExp[];
  areas: { match: RegExp; area: string }[];
  /** Files where every PR adds its own row (lists, workflow jobs): they overlap only where the edits touch. */
  registries: { match: RegExp; block: RegExp | null }[];
};

/** Repo config (.github/pr-overlap.json): every repo-specific word lives there, not here. */
export function parseConfig(raw: string): OverlapConfig {
  const j = JSON.parse(raw);
  for (const k of ["label", "weakLabel", "statusContext", "texts", "noise", "areas"]) if (j[k] == null) throw new Error(`pr-overlap config: manca ${k}`);
  return {
    label: j.label,
    weakLabel: j.weakLabel,
    statusContext: j.statusContext,
    texts: j.texts,
    noise: j.noise.map((r: string) => new RegExp(r)),
    areas: j.areas.map((a: { match: string; area: string }) => ({ match: new RegExp(a.match), area: a.area })),
    registries: (j.registries ?? []).map((r: { match: string; block?: string }) => ({
      match: new RegExp(r.match),
      block: r.block ? new RegExp(r.block) : null,
    })),
  };
}

/** The area a path belongs to: the component/screen folder or capability from the config, else the file itself. Null for noise. */
export function areaOf(path: string, cfg: OverlapConfig): string | null {
  if (cfg.noise.some((r) => r.test(path))) return null;
  for (const a of cfg.areas) {
    const m = a.match.exec(path);
    if (m) return a.area.replace(/\$(\d)/g, (_, i) => m[Number(i)] ?? "");
  }
  return path;
}

export type PrFile = { path: string; previousPath?: string | null };
/** A non-noise path a PR touches, with its area. */
export type AreaFile = { path: string; area: string };
/** Files of a PR with their areas; a rename counts on both sides. */
export function prFiles(files: PrFile[], cfg: OverlapConfig): AreaFile[] {
  const out = new Map<string, string>();
  for (const f of files) {
    for (const p of [f.path, f.previousPath]) {
      const a = p ? areaOf(p, cfg) : null;
      if (p && a) out.set(p, a);
    }
  }
  return [...out].sort(([x], [y]) => x.localeCompare(y)).map(([path, area]) => ({ path, area }));
}
/** Any markdown under openspec/: `spec.md` plus the one-file-per-requirement files (`specs/<cap>/<REQ-ID>.md`). */
export const isSpecPath = (p: string) => /^openspec\/(specs|changes)\/.*\.md$/.test(p);

/** Requirement ids in a markdown text (shared with the append guard). */
export const reqIdsIn = (text: string): string[] => headingIds(text);

/**
 * Requirements a PR APPENDS to a shared `openspec/specs/<cap>/spec.md`. Two PRs doing this at the end of
 * the same file conflict in the merge queue (GitHub ignores `merge=union`), so a new requirement goes in its
 * own file `openspec/specs/<cap>/<REQ-ID>.md`. Editing an existing requirement in `spec.md` stays free.
 */
export function appendedToSharedSpec(files: { path: string; head: string | null; base: string | null }[]): { path: string; id: string }[] {
  const out: { path: string; id: string }[] = [];
  for (const f of files) {
    if (!/^openspec\/specs\/[^/]+\/spec\.md$/.test(f.path) || !f.head || !f.base) continue; // a spec.md new to the tree is a new capability: no shared tail to fight over
    const before = new Set(headingIds(f.base));
    for (const id of headingIds(f.head)) if (!before.has(id)) out.push({ path: f.path, id });
  }
  return out;
}

/**
 * Requirement ids a PR introduces, from whole file texts (head vs base), not from
 * the diff: GitHub omits `patch` on large diffs and the id would slip through.
 * Change deltas count only their ADDED section, so two changes MODIFYing one id are fine.
 */
export function addedReqIds(specs: { path: string; head: string | null; base: string | null }[]): string[] {
  const ids = new Set<string>();
  for (const s of specs) {
    if (!s.head) continue;
    const pick = (t: string | null) => (t ? headingIds(s.path.includes("/changes/") ? addedSection(t) : t) : []);
    const before = new Set(pick(s.base));
    for (const id of pick(s.head)) if (!before.has(id)) ids.add(id);
  }
  return [...ids].sort();
}

/**
 * Where a PR edits a registry file, by line CONTENT, not line number: every PR has
 * its own base commit, so numbers drift between PRs while the text of a row does not.
 * `changed`: rows removed or rewritten. `near`: rows right above/below a changed row.
 * `anchors`: rows around a pure insertion. `blocks`: enclosing blocks (a ci.yml job)
 * of every edit, when the config names them.
 */
export type RegistryEdit = { changed: string[]; near: string[]; anchors: string[]; blocks: string[] };

/** Registry entry for a path, or null when the path is an ordinary file. */
export const registryOf = (path: string, cfg: OverlapConfig) => cfg.registries.find((r) => r.match.test(path)) ?? null;

// Rows like `},` or `]` are in every file: matching on them would make everything touch.
const rowKey = (t: string) => (/\w{3}/.test(t) ? t.trim() : null);

/** Parse a unified diff `patch` (REST pulls/files) into the rows it touches. */
export function registryEdit(patch: string, baseText: string | null, block: RegExp | null): RegistryEdit {
  const changed = new Set<string>();
  const near = new Set<string>();
  const anchors = new Set<string>();
  const lines: number[] = [];
  for (const hunk of patch.split(/^(?=@@ )/m)) {
    const h = /^@@ -(\d+)(?:,(\d+))? /.exec(hunk);
    if (!h) continue;
    // Base-side rows of the hunk (context and removals), with where the additions fall.
    const rows: { text: string; removed: boolean; n: number }[] = [];
    const insertsBefore = new Set<number>(); // index in rows a pure insertion precedes
    let n = Number(h[1]) + (h[2] === "0" ? 1 : 0);
    let lastRemoved = false;
    for (const line of hunk.split("\n").slice(1)) {
      if (line.startsWith("+")) {
        // A `+` right after a `-` rewrites that row, already in `changed`.
        if (!lastRemoved) insertsBefore.add(rows.length);
      } else if (line.startsWith(" ") || line.startsWith("-")) {
        lastRemoved = line.startsWith("-");
        rows.push({ text: line.slice(1), removed: lastRemoved, n: n++ });
      }
    }
    const add = (set: Set<string>, i: number) => {
      const k = rows[i] ? rowKey(rows[i].text) : null;
      if (k) set.add(k);
    };
    rows.forEach((r, i) => {
      if (!r.removed) return;
      add(changed, i);
      add(near, i - 1);
      add(near, i + 1);
      lines.push(r.n);
    });
    for (const i of insertsBefore) {
      add(anchors, i - 1);
      add(anchors, i);
      lines.push(rows[i - 1]?.n ?? rows[i]?.n ?? n);
    }
  }
  const blocks = new Set<string>();
  if (block && baseText) {
    const text = baseText.split("\n");
    for (const at of lines) {
      for (let i = Math.min(at, text.length) - 1; i >= 0; i--) {
        const m = block.exec(text[i]);
        if (m) {
          blocks.add(m[1] ?? m[0]);
          break;
        }
      }
    }
  }
  const sorted = (x: Set<string>) => [...x].sort();
  return { changed: sorted(changed), near: sorted(near), anchors: sorted(anchors), blocks: sorted(blocks) };
}

/**
 * Two edits of one registry file collide when they share a block, rewrite the same
 * row, or one edits right next to a row the other rewrites. Two pure insertions
 * never collide: appending a row each is what a registry is for.
 */
export function registryTouch(a: RegistryEdit, b: RegistryEdit): boolean {
  const meet = (xs: string[], ys: string[]) => xs.some((x) => ys.includes(x));
  if (meet(a.blocks, b.blocks)) return true;
  return meet(a.changed, [...b.changed, ...b.near, ...b.anchors]) || meet(b.changed, [...a.near, ...a.anchors]);
}

/** `edits`: registry path -> edit; null when the patch was not available (counts as touching). */
export type PrInfo = {
  number: number;
  title: string;
  isDraft: boolean;
  files: AreaFile[];
  reqIds: string[];
  edits?: Record<string, RegistryEdit | null>;
};
/**
 * `areas`: STRONG, the same file edited by both where the edits touch (registry
 * and test files only where hunks meet). `weakAreas`: same area through different
 * files, worth a look but not a queue. `reqIds`: blocking.
 */
export type Overlap = { number: number; title: string; areas: string[]; weakAreas: string[]; reqIds: string[] };
export const isStrong = (o: Overlap) => o.areas.length > 0 || o.reqIds.length > 0;

/** Overlaps of every open PR with every other. Drafts take no part: they are not asking to land. */
export function findAllOverlaps(prs: PrInfo[]): Map<number, Overlap[]> {
  const live = prs.filter((p) => !p.isDraft);
  const out = new Map<number, Overlap[]>(prs.map((p) => [p.number, []]));
  for (const me of live) {
    const myIds = new Set(me.reqIds);
    for (const o of live) {
      if (o.number === me.number) continue;
      const theirs = new Set(o.files.map((f) => f.path));
      const strong = new Set<string>();
      for (const f of me.files) {
        if (!theirs.has(f.path)) continue;
        const x = me.edits?.[f.path];
        const y = o.edits?.[f.path];
        if (!(x && y) || registryTouch(x, y)) strong.add(f.area);
      }
      const mine = new Set(me.files.map((f) => f.path));
      const weak = new Set<string>();
      const otherAreas = new Set(o.files.map((f) => f.area));
      for (const f of me.files) {
        if (strong.has(f.area) || !otherAreas.has(f.area)) continue;
        // Different files in a shared area: one side has a file the other does not.
        const differ = (a: AreaFile[], b: Set<string>) => a.some((g) => g.area === f.area && !b.has(g.path));
        if (differ(me.files, theirs) || differ(o.files, mine)) weak.add(f.area);
      }
      const reqIds = o.reqIds.filter((id) => myIds.has(id));
      if (strong.size || weak.size || reqIds.length)
        out.get(me.number)!.push({ number: o.number, title: o.title, areas: [...strong].sort(), weakAreas: [...weak].sort(), reqIds });
    }
  }
  return out;
}

const fill = (t: string, v: Record<string, string | number>) => t.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ""));

export function renderComment(overlaps: Overlap[], cfg: OverlapConfig): string {
  if (overlaps.length === 0) return `${COMMENT_MARKER}\n${cfg.texts.none}`;
  const header = overlaps.some(isStrong) ? cfg.texts.header : cfg.texts.weakHeader;
  const lines = [COMMENT_MARKER, fill(header, { n: overlaps.length }), ""];
  const list = (xs: string[]) => xs.slice(0, 8).map((a) => `\`${a}\``).join(", ") + (xs.length > 8 ? ` +${xs.length - 8}` : "");
  // Strong first, each line tagged, so the two kinds never read as one list.
  for (const o of [...overlaps].sort((a, b) => Number(isStrong(b)) - Number(isStrong(a)))) {
    const parts: string[] = [];
    if (o.reqIds.length) parts.push(fill(cfg.texts.blocking, { ids: o.reqIds.join(", ") }));
    if (o.areas.length) parts.push(fill(cfg.texts.areas, { areas: list(o.areas) }));
    if (o.weakAreas.length) parts.push(fill(cfg.texts.weak, { areas: list(o.weakAreas) }));
    lines.push(`- **${isStrong(o) ? cfg.texts.strongTag : cfg.texts.weakTag}** #${o.number} ${o.title}: ${parts.join(" · ")}`);
  }
  return lines.join("\n");
}

/** What GitHub currently shows for a PR, as read in the same query. */
export type PrState = {
  number: number;
  headOid: string;
  labels: string[];
  sticky: { id: number; body: string } | null;
  status: string | null;
};
export type Action =
  | { kind: "addLabel" | "removeLabel"; pr: number; label: string }
  | { kind: "postComment"; pr: number; body: string }
  | { kind: "editComment"; pr: number; id: number; body: string }
  | { kind: "setStatus"; pr: number; sha: string; state: "success" | "failure"; description: string };

/**
 * Bring every open PR in line with the recomputed overlaps, not only the one that
 * triggered the run: when A merges or drops a file, B must lose its label too.
 * Only differences are written, so a quiet run costs no API calls.
 */
export function plan(states: PrState[], overlaps: Map<number, Overlap[]>, me: number, cfg: OverlapConfig): Action[] {
  const acts: Action[] = [];
  for (const s of states) {
    const ov = overlaps.get(s.number) ?? [];
    const strong = ov.some(isStrong);
    const want = (label: string, on: boolean) => {
      const has = s.labels.includes(label);
      if (on && !has) acts.push({ kind: "addLabel", pr: s.number, label });
      if (!on && has) acts.push({ kind: "removeLabel", pr: s.number, label });
    };
    want(cfg.label, strong);
    want(cfg.weakLabel, !strong && ov.length > 0);
    const body = renderComment(ov, cfg);
    if (s.sticky && s.sticky.body.trim() !== body.trim()) acts.push({ kind: "editComment", pr: s.number, id: s.sticky.id, body });
    else if (!s.sticky && ov.length) acts.push({ kind: "postComment", pr: s.number, body });
    const clash = ov.filter((o) => o.reqIds.length);
    const state = clash.length ? "failure" : "success";
    // Status on both sides of a clash; elsewhere only fix what is already shown, plus the triggering PR.
    if (s.status?.toLowerCase() !== state && (clash.length || s.status || s.number === me)) {
      const description = clash.length ? fill(cfg.texts.statusClash, { prs: clash.map((o) => o.number).join(", #") }) : cfg.texts.statusOk;
      acts.push({ kind: "setStatus", pr: s.number, sha: s.headOid, state, description });
    }
  }
  return acts;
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
