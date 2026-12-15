/**
 * @covers MACHINE-26
 * The primary-role gate: each rule rejects a read outside its owners, accepts
 * the same text in an owner, ignores comments, and the real repo is clean.
 */
import { describe, expect, test } from "bun:test";
import { findRoleReads } from "../../scripts/check-primary-role-reads";

const OTHER = "server/routes/machines.ts";
const ROLE = "server/lib/primary-role.ts";

const CASES: Array<{ rule: string; text: string; owner: string }> = [
  { rule: "a", text: 'db.query("SELECT * FROM primary_state")', owner: ROLE },
  { rule: "b", text: "if (s.primaryMachineId === me) {}", owner: ROLE },
  { rule: "c", text: "const ok = lease.mayRunChannels(now);", owner: "server/lib/primary-lease-store.ts" },
  { rule: "d", text: 'const f = join(dir, "primary-state.json");', owner: "server/boot/core.ts" },
];

describe("check-primary-role-reads", () => {
  for (const c of CASES) {
    test(`rule ${c.rule}: rejected outside its owner`, () => {
      const hits = findRoleReads(OTHER, c.text);
      expect(hits.map((h) => h.rule)).toEqual([c.rule]);
      expect(hits[0]?.line).toBe(1);
    });
    test(`rule ${c.rule}: accepted in its owner`, () => {
      expect(findRoleReads(c.owner, c.text)).toEqual([]);
    });
    test(`rule ${c.rule}: a comment quoting it is accepted`, () => {
      for (const prefix of ["// ", " * ", "/* "]) expect(findRoleReads(OTHER, prefix + c.text)).toEqual([]);
    });
  }

  test("reversed comparison is caught too", () => {
    expect(findRoleReads(OTHER, "if (me !== s.primaryMachineId) {}")).toHaveLength(1);
  });

  test("the repo has no read outside getPrimaryRole()", () => {
    const r = Bun.spawnSync(["bun", "run", "scripts/check-primary-role-reads.ts"], {
      cwd: `${import.meta.dir}/../..`,
    });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
  });
});
