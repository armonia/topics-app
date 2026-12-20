#!/usr/bin/env bun
/**
 * scripts/collect-card-evidence.ts - the pictures and clips of the specs a pull request touched.
 *
 * WHY IT EXISTS
 * A spec usually writes its shots and its clip where Playwright puts them:
 * `testInfo.outputPath(...)` and the recorded `video.webm`, both under
 * `test-results/artifacts*`/<test folder>/. On 17/12 card 165d3ac3 did exactly
 * that, its CI was green, and the board still showed no proof: the `e2e` job
 * uploads only dedicated folders, and the agent on the cloud node left its own
 * copies in a scratch folder nobody can reach. `test-results/card-evidence/` is
 * the folder the board downloads onto the card (server/services/ci-card-evidence.ts);
 * this copies there, with no gesture from the spec, every png/jpg/webm/mp4 of a
 * test whose spec file the pull request changed.
 *
 * HOW A TEST FOLDER IS TIED TO ITS SPEC
 * Playwright names it `trimLongString(<spec path from testDir, no .spec.ts, "/" as "-">
 * + "-" + <title>, 60) + "-" + <project>`: past 60 characters only the first 26 survive,
 * then a `-<5 hex>-` hash and the tail. So a folder belongs to a spec when it starts
 * with the spec's slug, or, once trimmed, when its kept head is the start of it.
 *
 * USAGE (the e2e job, pull requests only)
 *   git diff --name-only HEAD^1 HEAD | bun run scripts/collect-card-evidence.ts
 * Best-effort: it never fails the job, it only says what it copied.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";

const TEST_DIR = "tests/e2e/";
const SPEC_RE = /\.(spec|test)\.(js|ts|jsx|tsx|mjs|mts|cjs|cts)$/;
const EVIDENCE_EXT = new Set([".png", ".jpg", ".jpeg", ".webm", ".mp4"]);
/** Playwright's `windowsFilesystemFriendlyLength` and the head `trimLongString` keeps of it. */
const FOLDER_MAX = 60;
const TRIMMED_HEAD = Math.floor((FOLDER_MAX - 7) / 2);
const TRIMMED_RE = new RegExp(`^.{${TRIMMED_HEAD}}-[0-9a-f]{5}-`);

/** The folder prefix of each changed e2e spec (`tests/e2e/chat/row.spec.ts` -> `chat-row`). */
export function specSlugs(changed: string[]): string[] {
  return changed
    .map((f) => f.trim())
    .filter((f) => f.startsWith(TEST_DIR) && SPEC_RE.test(f))
    .map((f) => f.slice(TEST_DIR.length).replace(SPEC_RE, "").replace(/\//g, "-"));
}

/** Whether a Playwright test output folder was produced by the spec with this slug. */
export function folderOfSpec(folder: string, slug: string): boolean {
  const prefix = `${slug}-`;
  if (folder.startsWith(prefix)) return true;
  return TRIMMED_RE.test(folder) && prefix.startsWith(folder.slice(0, TRIMMED_HEAD));
}

/** Every spec file under `tests/e2e`, repo-relative. */
function specFilesOnDisk(): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (SPEC_RE.test(name)) out.push(p);
    }
  };
  walk(TEST_DIR.slice(0, -1));
  return out;
}

/**
 * The spec a folder belongs to. Playwright's naming is ambiguous (`chat.spec` with title "row x"
 * and `chat-row.spec` with title "x" give the same folder), so the longest slug wins.
 */
export function ownerSlug(folder: string, allSlugs: string[]): string | null {
  let best: string | null = null;
  for (const s of allSlugs) if (folderOfSpec(folder, s) && (!best || s.length > best.length)) best = s;
  return best;
}

/** Copies the evidence files of the touched specs from `test-results/artifacts*` to `outDir/<folder>/`. */
export function collectCardEvidence(o: { resultsDir: string; outDir: string; changed: string[]; allSpecs?: string[] }): string[] {
  const slugs = new Set(specSlugs(o.changed));
  if (!slugs.size || !existsSync(o.resultsDir)) return [];
  const allSlugs = [...new Set([...slugs, ...specSlugs(o.allSpecs ?? specFilesOnDisk())])];
  const copied: string[] = [];
  for (const root of readdirSync(o.resultsDir).filter((n) => /^artifacts(-\d+)?$/.test(n))) {
    const rootDir = join(o.resultsDir, root);
    for (const folder of readdirSync(rootDir)) {
      const dir = join(rootDir, folder);
      if (!statSync(dir).isDirectory()) continue;
      const owner = ownerSlug(folder, allSlugs);
      if (!owner || !slugs.has(owner)) continue;
      const walk = (d: string, rel: string) => {
        for (const name of readdirSync(d)) {
          const p = join(d, name);
          const st = statSync(p);
          if (st.isDirectory()) walk(p, join(rel, name));
          else if (EVIDENCE_EXT.has(extname(name).toLowerCase()) && st.size > 0) {
            const destDir = join(o.outDir, folder, rel);
            mkdirSync(destDir, { recursive: true });
            copyFileSync(p, join(destDir, name));
            copied.push(join(folder, rel, name));
          }
        }
      };
      walk(dir, "");
    }
  }
  return copied.sort();
}

if (import.meta.main) {
  try {
    const changed = (await Bun.stdin.text()).split("\n").filter(Boolean);
    const copied = collectCardEvidence({ resultsDir: "test-results", outDir: "test-results/card-evidence", changed });
    console.log(copied.length ? `card evidence: ${copied.length} file(s)\n${copied.join("\n")}` : "card evidence: nothing from the touched specs");
  } catch (err) {
    console.log(`card evidence not collected: ${err}`);
  }
}
