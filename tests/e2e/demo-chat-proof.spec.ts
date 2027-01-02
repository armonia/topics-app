/** ONE RUN, NOT TO MERGE: the landing demo built from this tree, without and then with the answer an open chat reads. */
import { execSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const FILE = "client/src/demo/runtime/fetch.ts";
const CURED = readFileSync(FILE, "utf8");
const RULE = /^ *\/\/ An open chat counts the files it touched[^\n]*\n[^\n]*\\\/changes\([^\n]*\n/m;

function check(name: string) {
  execSync("bun run build:landing", { stdio: "inherit" });
  const run = spawnSync("node", ["scripts/check-demo.mjs", "landing/public"], { encoding: "utf8" });
  console.log(`\nDEMO-PROOF ${name}: exit ${run.status}\n${run.stdout}${run.stderr}`);
  return run;
}

test.describe.configure({ timeout: 900_000, retries: 0 });
test("without the answer the check is red on the chat, with it the demo is clean", () => {
  expect(RULE.test(CURED)).toBe(true);
  writeFileSync(FILE, CURED.replace(RULE, ""));
  let without;
  try { without = check("without"); } finally { writeFileSync(FILE, CURED); }
  const cured = check("with");
  expect(without.status, "without the answer").toBe(1);
  expect(without.stderr).toContain("opens without its message field");
  expect(cured.status, "with the answer").toBe(0);
});
