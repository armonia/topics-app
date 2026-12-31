/**
 * @covers MACHINE-26
 * The primary-role gate: each rule rejects a read outside its owners, accepts
 * the same text in an owner, ignores comments, catches the forms that once
 * slipped through (loose equality, bracket access, destructured alias, SQL on
 * several lines or quoted, a second role, a path in pieces; then a getter
 * exported by a data reader, an import alias of a builder, a second lease, the
 * key written as a string), and the real repo is clean.
 */
import { describe, expect, test } from "bun:test";
import { findRoleReads } from "../../scripts/check-primary-role-reads";

const OTHER = "server/routes/machines.ts";
const ROLE = "scripts/lib/db/primary-role.ts";
const DATA_READER = "server/lib/primary-boot-hold.ts";

const CASES: Array<{ rule: string; text: string; owner: string }> = [
  { rule: "a", text: 'db.query("SELECT * FROM primary_state");', owner: ROLE },
  { rule: "b", text: "if (s.primaryMachineId === me) {}", owner: ROLE },
  { rule: "c", text: "const ok = lease.mayRunChannels(now);", owner: "server/lib/primary-lease-store.ts" },
  { rule: "d", text: 'const f = join(dir, "primary-state.json");', owner: "server/boot/core.ts" },
  { rule: "e", text: "const role = createPrimaryRole({ db, stateFile, localMachineId });", owner: "server/boot/core.ts" },
  { rule: "f", text: "const lease = createPrimaryLeaseFromEnv({ machineId, clocks });", owner: "server/boot/core.ts" },
];

/**
 * The forms a verifier slipped past the line-regex version of this gate. The loose comparisons
 * run in a data reader, where a plain read is allowed: only the comparison itself can be caught.
 */
const BYPASSES: Array<{ name: string; rule: string; text: string; file?: string }> = [
  { name: "loose equality", rule: "b", text: "const { primaryMachineId } = role.state();\nif (primaryMachineId == me) {}", file: DATA_READER },
  { name: "loose inequality, reversed", rule: "b", text: "if (me != role.state().primaryMachineId) {}", file: DATA_READER },
  { name: "bracket access", rule: "b", text: 'if (s["primaryMachineId"] === me) {}' },
  { name: "destructured alias", rule: "b", text: "const { primaryMachineId: id } = role.state();\nif (id === me) {}" },
  { name: "SQL on several lines", rule: "a", text: "db.query(`SELECT epoch\n  FROM\n  primary_state`);" },
  { name: "quoted table name", rule: "a", text: "db.query('SELECT * FROM \"primary_state\"');" },
  { name: "table name in pieces", rule: "a", text: 'db.query("SELECT * FROM primary_" + "state");' },
  { name: "a second createPrimaryRole", rule: "e", text: "const r = createPrimaryRole(deps);" },
  { name: "a second initPrimaryRole", rule: "e", text: "const r = roleModule.initPrimaryRole(deps);" },
  { name: "state file path in pieces", rule: "d", text: 'const f = join(dir, "primary-" + "state.json");' },
  { name: "state file path in separate segments", rule: "d", text: 'const f = join(dir, "primary-state", ".json");' },
  { name: "state file name in a template", rule: "d", text: "const f = join(dir, `primary-${\"state\"}.json`);" },
  // Forms that are written by mistake, found by the verifier on efe44d93ba.
  { name: "a data reader exporting a getter of the field", rule: "b", file: DATA_READER, text: "export const chosenMachine = () => getPrimaryRole().state().primaryMachineId;" },
  { name: "a data reader exporting a function that returns the field", rule: "b", file: DATA_READER, text: "export function chosenMachine() {\n  const { primaryMachineId } = role.state();\n  return primaryMachineId ?? null;\n}" },
  { name: "a data reader exporting the field as a constant", rule: "b", file: DATA_READER, text: "export const chosen = role.state().primaryMachineId;" },
  { name: "a data reader exporting a getter by name", rule: "b", file: DATA_READER, text: "function chosenMachine() { return role.state().primaryMachineId; }\nexport { chosenMachine };" },
  { name: "a data reader comparing its own getter", rule: "b", file: DATA_READER, text: "function chosenMachine() { return role.state().primaryMachineId; }\nif (chosenMachine() === me) {}" },
  { name: "an import alias of createPrimaryRole", rule: "e", text: 'import { createPrimaryRole as make } from "../lib/primary-role";\nconst r = make(deps);' },
  { name: "a second lease from the environment", rule: "f", text: 'import { createPrimaryLeaseFromEnv } from "../lib/primary-lease";\nconst l = createPrimaryLeaseFromEnv(deps);' },
  { name: "a second lease built directly, through an alias", rule: "f", text: 'import { PrimaryLease as Lease } from "../lib/primary-lease";\nconst l = new Lease(deps);' },
  { name: "a second lease from a transfer", rule: "f", text: "const l = PrimaryLease.fromTransfer(deps, held);" },
  { name: "the key as a string through Reflect.get", rule: "b", text: 'if (Reflect.get(s, "primaryMachineId") === me) {}' },
  { name: "the key as a string in a variable", rule: "b", text: 'const key = "primaryMachineId";\nconst v = s[key];' },
  { name: "a data reader comparing through Reflect.get", rule: "b", file: DATA_READER, text: 'if (Reflect.get(s, "primaryMachineId") === me) {}' },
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
      for (const wrap of [(t: string) => `// ${t}`, (t: string) => `/* ${t} */`, (t: string) => `/**\n * ${t}\n */`]) {
        expect(findRoleReads(OTHER, wrap(c.text))).toEqual([]);
      }
    });
  }

  for (const b of BYPASSES) {
    test(`caught: ${b.name}`, () => {
      const hits = findRoleReads(b.file ?? OTHER, b.text);
      expect(hits.length).toBeGreaterThan(0);
      expect(new Set(hits.map((h) => h.rule))).toEqual(new Set([b.rule]));
    });
  }

  test("reversed comparison is caught too", () => {
    expect(findRoleReads(OTHER, "if (me !== s.primaryMachineId) {}").map((h) => h.rule)).toEqual(["b"]);
  });

  test("the line of a hit is the line the expression starts on", () => {
    expect(findRoleReads(OTHER, "const a = 1;\n\ndb.query(`SELECT\n FROM primary_state`);").map((h) => h.line)).toEqual([3]);
  });

  test("a data reader may pass the field on, never compare it, not even through an alias", () => {
    expect(findRoleReads(DATA_READER, "const { epoch, primaryMachineId } = role.state();\nsend({ epoch, machine: primaryMachineId });")).toEqual([]);
    expect(findRoleReads(DATA_READER, "const { primaryMachineId } = role.state();\nif (primaryMachineId === me) {}").map((h) => h.line)).toEqual([2]);
    expect(findRoleReads(DATA_READER, "const id = role.state().primaryMachineId;\nswitch (id) { default: }").map((h) => h.line)).toEqual([2]);
    expect(findRoleReads(DATA_READER, "if (role.state()[\"primaryMachineId\"] != me) {}").map((h) => h.rule)).toEqual(["b"]);
  });

  test("a data reader may export the field inside a bigger value, like a set of headers", () => {
    const headers = "export function nodeStateHeaders() {\n  const { epoch, primaryMachineId } = role.state();\n  return { epoch: String(epoch), primary: primaryMachineId };\n}";
    expect(findRoleReads(DATA_READER, headers)).toEqual([]);
  });

  test("the lease module, its boot wiring and the claim may build a lease", () => {
    for (const owner of ["server/lib/primary-lease.ts", "server/lib/primary-lease-wiring.ts", "server/lib/primary-lease-claim.ts"]) {
      expect(findRoleReads(owner, "const l = new PrimaryLease(deps);\nconst m = PrimaryLease.fromTransfer(deps, held);")).toEqual([]);
    }
  });

  test("a field called remainingMs is not the lease; a call to it is", () => {
    expect(findRoleReads(OTHER, "const left = countdown.remainingMs;")).toEqual([]);
    expect(findRoleReads(OTHER, "const left = lease.remainingMs();").map((h) => h.rule)).toEqual(["c"]);
  });

  test("writing the field in an object literal is not a read", () => {
    expect(findRoleReads(OTHER, "role.adopt({ primaryMachineId: target.id, epoch });")).toEqual([]);
  });

  test("the repo has no read outside getPrimaryRole()", () => {
    const r = Bun.spawnSync(["bun", "run", "scripts/check-primary-role-reads.ts"], {
      cwd: `${import.meta.dir}/../..`,
    });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
  });
});
