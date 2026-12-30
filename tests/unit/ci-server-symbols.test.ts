/**
 * The programs «Rust server» ships keep their debug symbols apart, and the step
 * that sets them aside can turn its job red. The behaviour on the real tools is
 * scripts/ops/ci-server-symbols-test.sh; this reads the workflow.
 *
 * @covers RUSTSRV-14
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
    const split = steps(name).find((part) => part.includes("ci-server-symbols.sh"))!;
    expect(split).not.toContain("continue-on-error");
    expect(job(name)).toContain("line-tables-only");
    const upload = steps(name).find((part) => part.includes(`name: ${artifact}\n`))!;
    expect(upload).toContain("path: symbols");
    // The program people download never carries them.
    const program = steps(name).filter((part) => part.startsWith("uses: actions/upload-artifact@") && part !== upload);
    for (const step of program) expect(step).not.toMatch(/symbols|dSYM|\.debug/);
  });
}

test("a change to the script starts the workflow", () => {
  expect(WORKFLOW.match(/"scripts\/ops\/ci-server-symbols\.sh"/g)).toHaveLength(2);
});
