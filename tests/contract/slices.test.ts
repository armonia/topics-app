/**
 * The HTTP contract of each slice, one server per slice. A slice adds
 * `slices/<id>.ts` (exports `cases`) and its own `golden/<id>.json`, so slices
 * written at the same time never touch the same file.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { startTarget, type Target } from "./target";
import { writeFixtureRepo, type Case } from "./cases";
import { answer, openGolden } from "./runner";

/** `target` and `repo` are placeholders while the names are read: build paths, start nothing. */
export type SliceCases = (target: Target, repo: string) => Case[];

const only = process.env.TOPICS_CONTRACT_SLICE;
const files = readdirSync(join(import.meta.dir, "slices")).filter((f) => f.endsWith(".ts")).sort();
const slices = files.map((f) => f.slice(0, -3)).filter((id) => !only || id === only);
if (only && !slices.length) throw new Error(`no tests/contract/slices/${only}.ts`);

for (const id of slices) {
  const { cases } = (await import(`./slices/${id}.ts`)) as { cases: SliceCases };
  describe(`slice ${id}`, () => {
    const golden = openGolden(join(import.meta.dir, "golden", `${id}.json`));
    const names = cases({ home: "/unused", dataDir: "/unused" } as Target, "/unused").map((c) => c.name);
    let target: Target;
    let repo: string;
    let built: Case[];

    beforeAll(async () => {
      target = await startTarget();
      repo = writeFixtureRepo(target);
      built = cases(target, repo);
    }, 120_000);

    afterAll(async () => {
      await target?.stop();
      golden.save();
    }, 60_000);

    // Two cases with one name would share one golden answer.
    test("every case has a name of its own", () => expect(new Set(names).size).toBe(names.length));

    for (const [i, name] of names.entries()) {
      test(name, async () => {
        const c = built[i]!;
        golden.check(`${c.method} ${name}`, await answer(target, repo, c));
      }, 120_000); // a case may wait for room on a busy machine (`again`)
    }
  });
}
