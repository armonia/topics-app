/**
 * THE BOOT FEEDS THE GATE WITH THE MEASURED PEAKS AND KEEPS THEM ON DISK.
 *
 * A textual test, narrow on purpose: the price logic and the registry have real
 * suites; what they cannot see is `bootDispatcher` handing the registry to the
 * gate and loading its file. Drop either line and every other suite stays green
 * while the gate silently goes back to the 4 GB list.
 *
 * @covers MACHINE-37
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "..");
const code = (file: string): string =>
  readFileSync(join(ROOT, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("bootDispatcher wiring of the measured card peaks", () => {
  const boot = code("server/boot/dispatcher.ts");

  test("the gate reads the registry's measured peaks", () => {
    expect(boot).toMatch(/^\s*measuredCardPeaksGB,\s*$/m);
    expect(boot).toMatch(/import \{[^}]*\bmeasuredCardPeaksGB\b[^}]*\} from "..\/lib\/card-memory-peaks"/);
  });

  test("the registry file is loaded at boot, from the app data folder", () => {
    expect(boot).toMatch(/loadCardPeaksFile\(join\(resolveAppDataDir\(\), "card-memory-peaks\.json"\)\)/);
  });
});
