/** THROWAWAY: types, lint and unit tests on a free runner. Never merged. */
import { spawnSync } from "node:child_process";
import { test } from "@playwright/test";
test.describe.configure({ timeout: 1_200_000, retries: 0 });
test("static", () => {
  const r = spawnSync("bash", ["scripts/.rc-node.sh", "static"], { encoding: "utf8", maxBuffer: 1e8 });
  console.log(`RC-STATIC\n${r.stdout}\n${r.stderr}`);
});
