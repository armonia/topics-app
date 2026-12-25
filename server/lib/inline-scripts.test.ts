// @covers PERMPOL-03
import { describe, expect, test } from "bun:test";
import { fixedRefusal } from "./permission-reviewer";
import { scheduledCommandRefusal } from "../schedule/command-refusal";

const OP = "rm -r /srv/example";
const FORMS: string[][] = [
  ["bash", "-c", "-e", OP],
  ["bash", "-c", "-o", "pipefail", OP],
  ["env", "-S", `bash -c '${OP}'`],
  ["env", `--split-string=${OP}`],
  ["tcsh", "-c", OP],
  ["node", "-e", `require("child_process").execSync("${OP}")`],
  ["node", "-e", `require("child_process").execFileSync("rm", ["-r", "/srv/example"])`],
  ["osascript", "-e", `do shell script "${OP}"`],
];
const quote = (a: string) => `'${a.replaceAll("'", `'\\''`)}'`;

describe("PERMPOL-03: a script given inline is judged like the line itself", () => {
  for (const argv of FORMS) {
    test(argv.join(" "), () => {
      expect(scheduledCommandRefusal({ argv, stdin: null, cwd: "/srv/project" })).not.toBeNull();
      const line = argv.map(quote).join(" ");
      expect(fixedRefusal({ toolName: "Bash", input: { command: line }, cwd: "/srv/project" })).not.toBeNull();
    });
  }
  // Operations and forms the plain reading did not reach.
  for (const [op, argv] of [
    ["a quoted option", ["bash", "-c", "-e", "git reset '--hard'"]],
    ["tcsh", ["tcsh", "-c", "git push origin +topic"]],
    ["node", ["node", "-e", `require("child_process").execSync("git push origin +topic")`]],
    ["osascript", ["osascript", "-e", `do shell script "git push origin +topic"`]],
  ] as const) {
    test(`refused: ${op}`, () => {
      expect(fixedRefusal({ toolName: "Bash", input: { command: argv.map(quote).join(" ") }, cwd: "/srv/project" })).not.toBeNull();
    });
  }
  test("a harmless inline script stays allowed", () => {
    for (const argv of [["bash", "-c", "-e", "echo ok"], ["node", "-e", `console.log("ok")`], ["env", "-S", "echo ok"]]) {
      expect(scheduledCommandRefusal({ argv, stdin: null, cwd: "/srv/project" })).toBeNull();
    }
  });
});
