/**
 * Pictures and clips a spec writes under `test-results/card-evidence/` are uploaded by the CI job
 * as the `card-evidence-<shard>` artifact. A card delivered from a node whose agent cannot reach
 * its own scratch folder would otherwise show none of them: this brings them onto the card.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { tmpdir } from "node:os";
import type { TaskService } from "./tasks";
import { topicsHome } from "./daemon-state";

export const CARD_EVIDENCE_ARTIFACT = "card-evidence-*";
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
export function collectEvidenceFiles(dir: string): string[] {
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
  return [...found.keys()].sort().slice(0, CARD_EVIDENCE_MAX_FILES).map((k) => found.get(k)!);
}

/**
 * Downloads the evidence artifacts of the CI run of `sha` and copies the files to `outDir`.
 * Best-effort: no run, no artifact, no `gh` all answer an empty list.
 */
export async function fetchCardEvidence(input: { cwd: string; sha: string; outDir: string; run: Run }): Promise<string[]> {
  const { cwd, sha, outDir, run } = input;
  const list = await run(["gh", "run", "list", "--commit", sha, "--workflow", "ci.yml", "--limit", "1", "--json", "databaseId", "-q", ".[0].databaseId"], cwd);
  const id = list.out.trim();
  if (list.code !== 0 || !/^\d+$/.test(id)) return [];
  const tmp = mkdtempSync(join(tmpdir(), "card-evidence-"));
  try {
    const dl = await run(["gh", "run", "download", id, "-p", CARD_EVIDENCE_ARTIFACT, "-D", tmp], cwd);
    if (dl.code !== 0) return [];
    const files = collectEvidenceFiles(tmp);
    if (!files.length) return [];
    mkdirSync(outDir, { recursive: true });
    const seen = new Set<string>();
    return files.map((f, i) => {
      let name = basename(f);
      if (seen.has(name)) name = `${basename(dirname(f))}-${name}`;
      if (seen.has(name)) name = `${i}-${name}`;
      seen.add(name);
      const dest = join(outDir, name);
      copyFileSync(f, dest);
      return dest;
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Pictures and clips of the card's specs land in the card's file list once its CI is green. Best-effort. */
export async function attachCardEvidence(o: {
  svc: Pick<TaskService, "get" | "addComment">;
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
    const outDir = join(topicsHome(), "media", "ci-evidence", o.taskId, sha.slice(0, 12));
    if (existsSync(outDir)) return;
    const files = await fetchCardEvidence({ cwd, sha, outDir, run: o.run });
    if (!files.length) return;
    o.svc.addComment({ taskId: o.taskId, author: "system", kind: "service", content: `Foto e video dei test della CI su ${sha.slice(0, 8)}.`, media: files });
  } catch (err) { console.warn("[ci-card-evidence]", err); }
}
