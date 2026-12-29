/**
 * The one door to the checks (`door.ts`), through `bun run check`.
 * @covers QG-SCRIPTS-DOOR-01
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { HAND_CHECKS, commandFor } from "./door";

const root = resolve(import.meta.dir, "../..");
const run = (...args: string[]) => spawnSync("bun", ["run", "check", ...args], { cwd: root, encoding: "utf8" });
const { scripts } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};

describe("bun run check <name>", () => {
  it("runs a check that package.json names, and returns its exit code", () => {
    const green = run("nul");
    expect(green.stdout + green.stderr).toContain("check-nul-bytes");
    expect(green.status).toBe(0);
  });

  it("is exit 2 with the list on a name that does not exist, and on no name", () => {
    for (const args of [["no-such-check"], []]) {
      const r = run(...args);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("quality-bar");
    }
  });

  it("holds each check in one place, and only programs that exist", () => {
    for (const [name, { cmd }] of Object.entries(HAND_CHECKS)) {
      expect(scripts[`check:${name}`]).toBeUndefined();
      expect(commandFor(name, scripts)).toBe(cmd);
      for (const path of cmd.match(/(?:scripts|tests)\/[\w./-]+/g) ?? []) {
        expect(existsSync(resolve(root, path))).toBe(true);
      }
    }
  });
});
