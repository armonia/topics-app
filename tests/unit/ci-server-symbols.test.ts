/**
 * The programs «Rust server» ships keep their debug symbols apart, and symbols that
 * fail never hold back the program they belong to. The behaviour on the real tools is
 * scripts/ops/ci-server-symbols-test.sh; this reads the workflow.
 *
 * @covers RUSTSRV-15
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOW = readFileSync(join(import.meta.dir, "../..", ".github/workflows/server-rs.yml"), "utf8");
const job = (name: string) => WORKFLOW.split(/^ {2}(?=[a-z0-9-]+:$)/m).find((part) => part.startsWith(`${name}:`)) ?? "";
const steps = (name: string) => job(name).split(/^ {6}- /m);

for (const [name, artifact] of [
  ["macos-arm64", "topics-server-rs-symbols-macOS-arm64"],
  ["contract", "topics-server-rs-symbols-Linux"],
] as const) {
  test(`${name} sets the symbols aside, checked, in an artifact of their own`, () => {
    const split = steps(name).find((part) => part.includes("run: bash scripts/ops/ci-server-symbols.sh"))!;
    expect(job(name)).toContain("line-tables-only");
    const upload = steps(name).find((part) => part.includes(`name: ${artifact}\n`))!;
    expect(upload).toContain("path: symbols");
    // Neither step can stop the job, and symbols that failed their check are not uploaded.
    expect(split).toContain("id: symbols\n");
    for (const step of [split, upload]) expect(step).toMatch(/^ {8}continue-on-error: true$/m);
    expect(upload).toMatch(/^ {8}if: .*steps\.symbols\.outcome == 'success'$/m);
    // The program people download never carries them.
    const program = steps(name).filter((part) => part.startsWith("uses: actions/upload-artifact@") && part !== upload);
    for (const step of program) expect(step).not.toMatch(/symbols|dSYM|\.debug/);
  });
}

test("the Mac program is uploaded before its symbols are touched", () => {
  const all = steps("macos-arm64");
  const at = (text: string) => all.findIndex((part) => part.includes(text));
  expect(at("name: topics-server-rs-macOS-arm64\n")).toBeGreaterThan(-1);
  expect(at("name: topics-server-rs-macOS-arm64\n")).toBeLessThan(at("run: bash scripts/ops/ci-server-symbols.sh"));
});

test("the Linux program is stripped even when its symbols fail", () => {
  const strip = steps("contract").find((part) => part.includes("run: strip --strip-all bin/topics-server-rs"))!;
  expect(strip).toContain("if: steps.symbols.outcome == 'failure'");
});

test("a change to the script starts the workflow", () => {
  expect(WORKFLOW.match(/"scripts\/ops\/ci-server-symbols\.sh"/g)).toHaveLength(2);
});
