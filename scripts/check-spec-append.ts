// A new requirement goes in its own file, never at the end of the shared spec.md: two cards doing that in
// parallel conflict in the merge queue (18-19/12/2026: #4346 vs #4318, and KANBAN-143 lost in a bad resolution).
// Usage: bun run scripts/check-spec-append.ts [--base <rev>]   (default origin/main). Exit 1 on a violation.
import { execFileSync } from "node:child_process";
import { appendedToSharedSpec } from "./pr-overlap-lib";

const i = process.argv.indexOf("--base");
const base = i > 0 ? process.argv[i + 1]! : "origin/main";
const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 64 << 20 });
const show = (rev: string, p: string): string | null => {
  try { return execFileSync("git", ["show", `${rev}:${p}`], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; }
};

const mergeBase = git("merge-base", base, "HEAD").trim();
const changed = git("diff", "--name-only", mergeBase, "HEAD", "--", "openspec/specs").split("\n").filter(Boolean);
const bad = appendedToSharedSpec(changed.map((path) => ({ path, base: show(mergeBase, path), head: show("HEAD", path) })));
for (const b of bad) {
  const cap = b.path.split("/")[2];
  console.error(`spec-append: ${b.id} è aggiunto in ${b.path}. Scrivilo in openspec/specs/${cap}/${b.id}.md (un file per requisito).`);
}
if (bad.length) process.exit(1);
console.log(`spec-append: nessun requisito nuovo in fondo a una spec.md (${changed.length} file spec toccati)`);
