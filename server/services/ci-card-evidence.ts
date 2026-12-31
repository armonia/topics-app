/**
 * Pictures and clips a spec writes under `test-results/card-evidence/` are uploaded by the CI job
 * as the `card-evidence-<shard>` artifact. A card delivered from a node whose agent cannot reach
 * its own scratch folder would otherwise show none of them: this brings them onto the card.
 */
import { readFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import type { TaskService } from "./tasks";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { pickPreviewView } from "../../shared/preview-view";
import { isDurablePreviewEvidence } from "./preview-own-evidence";
import { selectSpecs } from "../../scripts/check-e2e-touched";

export const CARD_EVIDENCE_ARTIFACT = "card-evidence-*";
/** The merged shots of every e2e shard; the shots of a spec the card did not write live here. */
export const E2E_SCREENS_ARTIFACT = "e2e-screens";
const EVIDENCE_EXT = new Set([".png", ".jpg", ".jpeg", ".webm", ".mp4"]);
/** The comment cap of `addComment` is 8 files. */
export const CARD_EVIDENCE_MAX_FILES = 8;
export const CARD_EVIDENCE_MAX_BYTES = 25 * 1024 * 1024;

type Run = (argv: string[], cwd: string) => Promise<{ code: number; out: string }>;

/**
 * Every evidence file under `dir`, sorted by name, bounded by count and size. `gh run download`
 * puts each artifact in a folder of its own (`card-evidence-<shard>/`): the same test can run in
 * two shards (its tier and `e2e (0)`'s touched specs), so a path seen in one artifact is skipped in the next.
 */
export function collectEvidenceFiles(dir: string, limit: number = CARD_EVIDENCE_MAX_FILES): string[] {
  const found = new Map<string, string>();
  const walk = (d: string, rel: string[]) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p, [...rel, name]);
      else if (EVIDENCE_EXT.has(extname(name).toLowerCase()) && st.size > 0 && st.size <= CARD_EVIDENCE_MAX_BYTES) {
        const key = [...rel.slice(1), name].join("/");
        if (!found.has(key)) found.set(key, p);
      }
    }
  };
  if (existsSync(dir)) walk(dir, []);
  return [...found.keys()].sort().slice(0, limit).map((k) => found.get(k)!);
}

/** Folds a path or name to lowercase letters and digits, so `BoardCard` matches `board-card`. */
const fold = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** A template literal, or the basename of a path, that may compose a shot name: `file-hover-${name}-${theme}`. */
const COMPOSED_NAME = /[`/]((?:[A-Za-z0-9_-]|\$\{[^{}`]*\})+)(?:\.png)?`/g;

/** The shot names a spec composes, each `${...}` a variable part. One that is nearly all variable names nothing. */
function composedNames(text: string): RegExp[] {
  return [...text.matchAll(COMPOSED_NAME)]
    .filter((m) => m[1]!.includes("${"))
    .map((m) => m[1]!.split(/\$\{[^{}`]*\}/))
    .filter((parts) => fold(parts.join("")).length >= 4)
    .map((parts) => new RegExp(`^${parts.join(".+")}$`));
}

/**
 * The picture, among the CI ones, that shows the surface the card touched, or null.
 * A shot qualifies when its path names the view of the diff (`pickPreviewView`) or a
 * touched client component; no match means the card says so instead of showing the
 * generic example topic. The 1440 width wins among equals.
 * When the card wrote or changed a related spec, only its specs are asked.
 */
export function pickEvidencePreview(paths: readonly string[], touched: readonly string[], specs: readonly { file: string; text: string; rank: number }[] = []): string | null {
  const ui = touched.filter((f) => f.startsWith("client/src/") && !/\.(test|spec)\./.test(f));
  if (!ui.length) return null;
  // First choice: the shots a related spec WRITES. A shot belongs to a spec when the spec source
  // names its stem (`visual-proof/<stem>`, width suffix dropped), whole or composed; specs come
  // strongest link first. The card's own specs, when it has any, are the only ones: a shot of a
  // spec it did not touch shows another surface.
  if (specs.length) {
    const pngs = [...paths].filter((p) => /\.png$/i.test(p)).sort();
    const own = specs.filter((s) => touched.includes(s.file));
    for (const spec of [...(own.length ? own : specs)].sort((a, b) => a.rank - b.rank)) {
      const stemOf = (p: string) => basename(p, extname(p)).replace(/-\d{3,4}$/, "");
      const named = pngs.filter((p) => stemOf(p).length >= 5 && spec.text.includes(stemOf(p)));
      const composed = named.length ? [] : composedNames(spec.text);
      // A composed name may carry the width in its middle: the whole file name is tried too.
      const mine = named.length ? named : pngs.filter((p) => stemOf(p).length >= 5 && composed.some((re) => re.test(stemOf(p)) || re.test(basename(p, extname(p)))));
      if (mine.length) return mine.find((p) => /1440/.test(p)) ?? mine[0]!;
    }
    return null;
  }
  const tokens = new Set<string>();
  const view = pickPreviewView(ui);
  if (view) tokens.add(view === "tabs" ? "tab" : view);
  // A shot is named after its SPEC, not after the component: the specs the card touches name the surface.
  for (const f of touched) {
    const m = /^tests\/e2e\/(.+)\.spec\.[cm]?[jt]s$/.exec(f);
    const spec = m ? fold(m[1]!.split("/").pop() ?? "") : "";
    if (spec.length >= 5) tokens.add(spec);
  }
  for (const f of ui) {
    const base = fold((f.split("/").pop() ?? "").replace(/\.[^.]+$/, ""));
    if (base.length >= 5) tokens.add(base);
  }
  let best: { path: string; score: number } | null = null;
  for (const path of [...paths].sort()) {
    if (!/\.png$/i.test(path)) continue;
    const name = fold(path);
    let score = 0;
    for (const t of tokens) if (name.includes(t)) score += 1;
    if (score === 0) continue;
    if (name.includes("1440")) score += 0.5;
    if (!best || score > best.score) best = { path, score };
  }
  return best?.path ?? null;
}

/**
 * Downloads the evidence artifacts of the CI run of `sha` and copies the files to `outDir`.
 * Best-effort: no run, no artifact, no `gh` all answer an empty list.
 */
export async function fetchCardEvidence(input: { cwd: string; sha: string; outDir: string; run: Run; touched?: string[]; result?: { preview: string | null; runFound: boolean } }): Promise<string[]> {
  const { cwd, sha, outDir, run } = input;
  const list = await run(["gh", "run", "list", "--commit", sha, "--workflow", "ci.yml", "--limit", "1", "--json", "databaseId", "-q", ".[0].databaseId"], cwd);
  const id = list.out.trim();
  if (list.code !== 0 || !/^\d+$/.test(id)) return [];
  if (input.result) input.result.runFound = true;
  const tmp = mkdtempSync(join(tmpdir(), "card-evidence-"));
  try {
    // Two artifacts, each in a folder of its own, each allowed to be missing: a card's own evidence
    // (`card-evidence-*`) and the merged shots of the e2e job (`e2e-screens`).
    const all: string[] = [];
    for (const [i, pattern] of [CARD_EVIDENCE_ARTIFACT, E2E_SCREENS_ARTIFACT].entries()) {
      const dir = join(tmp, String(i));
      const dl = await run(["gh", "run", "download", id, "-p", pattern, "-D", dir], cwd);
      if (dl.code === 0) all.push(...collectEvidenceFiles(dir, Number.MAX_SAFE_INTEGER));
    }
    if (!all.length) return [];
    // The choice is made over EVERY file; the cap only trims what is attached next to the chosen one.
    const chosen = input.touched ? pickEvidencePreview(all, input.touched, relatedSpecs(cwd, input.touched)) : null;
    const files = [...(chosen ? [chosen] : []), ...all.filter((f) => f !== chosen && !/\.txt$|\.json$/.test(f))].slice(0, CARD_EVIDENCE_MAX_FILES);
    mkdirSync(outDir, { recursive: true });
    const seen = new Set<string>();
    let previewDest: string | null = null;
    const copied = files.map((f, i) => {
      let name = basename(f);
      if (seen.has(name)) name = `${basename(dirname(f))}-${name}`;
      if (seen.has(name)) name = `${i}-${name}`;
      seen.add(name);
      const dest = join(outDir, name);
      copyFileSync(f, dest);
      if (f === chosen) previewDest = dest;
      return dest;
    });
    if (input.result) input.result.preview = previewDest;
    return copied;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The e2e specs related to the touched files (same selection as `check:e2e-touched`), with their source. */
function relatedSpecs(cwd: string, touched: readonly string[]): { file: string; text: string; rank: number }[] {
  try {
    const dir = join(cwd, "tests/e2e");
    const all = readdirSync(dir).filter((n) => n.endsWith(".spec.ts")).map((n) => ({ file: `tests/e2e/${n}`, text: readFileSync(join(dir, n), "utf8") }));
    const text = new Map(all.map((s) => [s.file, s.text]));
    return selectSpecs([...touched], all, (f) => readFileSync(join(cwd, f), "utf8")).map((p) => ({ file: p.file, text: text.get(p.file) ?? "", rank: p.rank }));
  } catch {
    return [];
  }
}

/** Files the delivery commit changes against main. Empty when git cannot tell. */
async function touchedFiles(run: Run, cwd: string, sha: string): Promise<string[]> {
  const r = await run(["git", "diff", "--name-only", `origin/main...${sha}`], cwd).catch(() => ({ code: 1, out: "" }));
  return r.code === 0 ? r.out.split("\n").map((l) => l.trim()).filter(Boolean) : [];
}

/** Pictures and clips of the card's specs land in the card's file list once its CI is green. Best-effort. */
export async function attachCardEvidence(o: {
  svc: Pick<TaskService, "get" | "addComment" | "update">;
  repoOf?: (taskId: string) => Promise<string | null>;
  taskId: string;
  run: Run;
  /** Commit and checkout the pre-review CI was measured on; default: the card's delivery commit and repo. */
  at?: { sha: string; cwd: string };
}): Promise<void> {
  try {
    const sha = o.at?.sha ?? o.svc.get(o.taskId)?.task.deliveryCommit ?? null;
    const cwd = o.at?.cwd ?? (o.repoOf ? await o.repoOf(o.taskId).catch(() => null) : null);
    if (!sha || !cwd) return;
    const cardDir = join(topicsHome(), "media", "ci-evidence", o.taskId);
    const outDir = join(cardDir, sha.slice(0, 12));
    if (existsSync(outDir)) return;
    const touched = await touchedFiles(o.run, cwd, sha);
    const result = { preview: null as string | null, runFound: false };
    const files = await fetchCardEvidence({ cwd, sha, outDir, run: o.run, touched, result });
    const touchesUi = touched.some((f) => f.startsWith("client/src/"));
    const current = (o.svc.get(o.taskId)?.task.previewImage ?? "").trim();
    // A shot this function put on the card for an earlier commit: ours to replace, unlike an agent's.
    const fromEarlierCommit = current.startsWith(cardDir + sep) && !current.startsWith(outDir + sep);
    const staleNote = `La CI su ${sha.slice(0, 8)} non ha uno scatto della parte di app toccata: l'anteprima sulla card è di un commit precedente.`;
    if (!files.length) {
      if (result.runFound && (fromEarlierCommit || touchesUi)) o.svc.addComment({ taskId: o.taskId, author: "system", kind: "service", content: fromEarlierCommit ? staleNote : `Nessuno scatto e2e della CI su ${sha.slice(0, 8)}: l'anteprima non mostra la parte di app toccata dalla card.` });
      return;
    }
    o.svc.addComment({ taskId: o.taskId, author: "system", kind: "service", content: `Foto e video dei test della CI su ${sha.slice(0, 8)}.`, media: files });
    if (result.preview) {
      // An agent's own preview is never overwritten.
      if (fromEarlierCommit || !isDurablePreviewEvidence(current)) o.svc.update({ taskId: o.taskId, actor: "agent", by: "verifier", patch: { previewImage: result.preview } });
    } else if (fromEarlierCommit || touchesUi) o.svc.addComment({ taskId: o.taskId, author: "system", kind: "service", content: fromEarlierCommit ? staleNote : "Nessuno scatto e2e mostra la parte di app toccata: l'anteprima resta quella automatica, che può essere il topic di esempio." });
  } catch (err) { console.warn("[ci-card-evidence]", err); }
}
