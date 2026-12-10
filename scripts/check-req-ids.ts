// Requirement ids must never collide (MOBILE-CHROME-14 was used twice on 10/12).
// Reads openspec/specs and the active changes; exits 1 on any collision.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { reqIdCollisions } from "./pr-overlap-lib";

function specFiles(dir: string): string[] {
  let out: string[] = [];
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out = out.concat(specFiles(p));
    else if (e === "spec.md") out.push(p);
  }
  return out;
}

const root = process.argv[2] ?? "openspec";
const read = (p: string) => ({ path: p, text: readFileSync(p, "utf8") });
const main = specFiles(join(root, "specs")).map(read);
const changes = readdirSync(join(root, "changes"))
  .filter((c) => c !== "archive")
  .flatMap((c) => specFiles(join(root, "changes", c, "specs")))
  .map(read);
const errors = reqIdCollisions(main, changes);
for (const e of errors) console.error(`req-id: ${e}`);
if (errors.length) process.exit(1);
console.log(`req-id: ${main.length} spec e ${changes.length} delta, nessun id doppio`);
// fake 2
