// The installed package is a COPY of the files listed in package.json "files". A module that index.mjs
// imports but that is missing from that list makes the installed gateway crash at boot.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const listed = new Set(pkg.files);

// Local (./x.mjs) imports of the entry point and, transitively, of every local module it pulls in.
const seen = new Set(), queue = ["index.mjs"];
while (queue.length) {
  const f = queue.pop();
  if (seen.has(f)) continue;
  seen.add(f);
  const src = readFileSync(join(root, f), "utf8");
  for (const m of src.matchAll(/(?:from\s+|import\s*\()\s*["']\.\/([^"']+)["']/g)) queue.push(m[1]);
}
const missing = [...seen].filter((f) => !listed.has(f));
assert.deepEqual(missing, [], `imported by index.mjs but not in package.json "files": ${missing.join(", ")}`);
assert.ok(seen.has("platform-filter.mjs") && seen.has("config.mjs"), "the import scan found the new modules");
console.log(`  ✓ package "files" covers every local module the entry point imports (${[...seen].join(", ")})`);
