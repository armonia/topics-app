/**
 * One matrix for the heavy commands that must never start on the host Mac,
 * whichever path launches them: the recogniser every Topics path shares
 * (native bash, run_command, run_script, an indirect shell script) has to
 * call each of them heavy, and keep light commands light.
 * The external harnesses (jcode, Claude Code, Codex) share the machine's own
 * guard, which lives outside this repository.
 * @covers HOOKS-02
 * @covers KANBAN-114
 */
import { describe, expect, test } from "bun:test";
import CASES from "../../native/turn-host/src/heavy-command.cases.json";
import { isHeavyCommand } from "./heavy-command";

const HEAVY = [
  `bun -e 'import {chromium} from "playwright"; await chromium.launch()'`,
  "node -e \"require('playwright').chromium.launch()\"",
  "bun test",
  "colima start",
  "npx next dev",
  "bun run next dev -p 3001",
];
/** A heavy command named in a text the program only reads or writes. */
const QUOTED = [
  "git grep \"cargo test\"",
  "rg 'cargo test' .",
  "git commit -m \"fix cargo test\"",
  "cd app && git grep -n \"bun test\" -- .github | head -20",
  "board-card \"cargo test waits in the line\"",
  "echo \"run bun test later\" > notes.md",
  "x=$(grep -c \"bun test\" package.json)",
  "sed -i \"s/bun test/bun run test/\" README.md",
  "cat > notes.md <<'EOF'\nRun cargo test first.\nEOF",
  "git commit -m \"$(cat <<'EOF'\nfix: cargo test waits\nEOF\n)\"",
];
/** The same text where something runs it. */
const RUN = [
  "bash -c \"cargo test\"",
  "ssh host \"cargo test\"",
  "offload \"cargo test\"",
  "node -e \"require('child_process').execSync('bun test')\"",
  "echo \"bun test\" | sh",
  "git rebase -x \"bun test\" main",
  "echo \"$(bun test)\"",
  "bash -c \"$(echo 'bun test')\"",
  "bash <<'EOF'\ncargo test\nEOF",
  "cat > run.sh <<'EOF'\nbun test\nEOF\nbash run.sh",
  "git grep \"x\" && cargo test",
];
const PATHS: Array<[string, (c: string) => string]> = [
  ["native bash", (c) => c],
  ["run_command", (c) => c],
  ["run_script body", (c) => `npm run x # ${c}\n${c}`],
  ["indirect shell script", (c) => `bash -c '${c.replace(/'/g, "'\\''")}'`],
  ["chained", (c) => `cd app && ${c}`],
];

describe("heavy commands are recognised on every path", () => {
  for (const [path, wrap] of PATHS) {
    for (const cmd of HEAVY) {
      test(`${path}: ${cmd.slice(0, 40)}`, () => expect(isHeavyCommand(wrap(cmd))).toBe(true));
    }
  }
  for (const c of QUOTED) test(`text only: ${c.slice(0, 40)}`, () => expect(isHeavyCommand(c)).toBe(false));
  for (const c of RUN) test(`text that runs: ${c.slice(0, 40)}`, () => expect(isHeavyCommand(c)).toBe(true));
  for (const c of CASES.light) test(`only names it: ${c}`, () => expect(isHeavyCommand(c)).toBe(false));
  for (const c of CASES.replies) test(`a reply never waits: ${c}`, () => expect(isHeavyCommand(c)).toBe(false));
  for (const c of CASES.heavy) test(`launches it: ${c}`, () => expect(isHeavyCommand(c)).toBe(true));
  test("light commands stay light", () => {
    for (const c of ["ls", "git status", "echo next developer", "colima status"]) expect(isHeavyCommand(c)).toBe(false);
  });
});
