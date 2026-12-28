/**
 * HTTP contract of the files and git slice, on a server of its own: these cases
 * write, move and commit, and would change what the sweep of `http.test.ts`
 * reads. Recorded in `golden-files.json`.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, test } from "bun:test";
import { join } from "node:path";
import type { Case } from "./cases";
import { filesFixturePaths, filesScenarios, writeFilesFixture } from "./files-cases";
import { answer, openGolden } from "./runner";
import { startTarget, type Target } from "./target";

let target: Target;
const contract = openGolden(join(import.meta.dir, "golden-files.json"));

beforeAll(async () => {
  target = await startTarget();
  writeFilesFixture(target);
}, 120_000);

afterAll(async () => {
  await target?.stop();
  contract.save();
}, 60_000);

describe("files and git", () => {
  const names = filesScenarios({ home: "/unused" }, filesFixturePaths("/unused")).map((c) => c.name);
  let cases: Case[];
  for (const [i, name] of names.entries()) {
    test(name, async () => {
      cases ??= filesScenarios(target, filesFixturePaths(target.home));
      const c = cases[i]!;
      contract.check(`${c.method} ${name}`, await answer(target, target.home, c), c.match);
    }, 30_000);
  }
});
