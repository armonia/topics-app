/**
 * `bun run gates:ci`: the CI "gates" job replayed locally, before a push.
 *
 * `gates:fast` covers only a slice of what the job runs, and a red found by CI
 * costs a full round (~20 min). The command list is read from
 * .github/workflows/ci.yml on every run, so it cannot fall behind the workflow.
 *
 * Exit 0 all green, 1 any red, 2 when ci.yml cannot be read the expected way
 * (a measurement that did not happen is never a green).
 *
 * Unit tests are not picked here: `bun run test:touched` owns that.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const CODE_FILE = /\.(tsx?|[cm]?js|rs|css)$/;
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const RESET = "\x1b[0m";

/** Untracked code files: gates enumerate with `git ls-files`, so these would be invisible to them. */
export function untrackedCode(files: readonly string[]): string[] {
  return files.filter((f) => CODE_FILE.test(f));
}

/** The body of the `gates:` job, from its key to the next top-level job key. */
export function gatesJob(ciYaml: string): string | null {
  const m = ciYaml.match(/^ {2}gates:\s*\n([\s\S]*?)(?=^ {2}[\w-]+:\s*$|(?![\s\S]))/m);
  return m ? m[1] : null;
}

/**
 * The commands the gates job runs that a local replay can run too: the
 * `bun run check:|gates:|lint:` lines of the "Static guard rails" step (from
 * its `- name:` to the next one), plus `bun run lint` and `bun run typecheck`
 * when they are steps of their own. Null when the step is missing.
 */
export function gateCommands(ciYaml: string): string[] | null {
  const step = ciYaml.match(/- name: Static guard rails.*\n([\s\S]*?)(?=\n\s+- name:|(?![\s\S]))/);
  if (!step) return null;
  const cmds = [...step[1].matchAll(/^\s+(bun run (?:check|gates|lint):[\w:-]+)\s*$/gm)].map((m) => m[1]);
  if (/^\s+(?:run: )?bun run lint\s*$/m.test(ciYaml)) cmds.push("bun run lint");
  const job = gatesJob(ciYaml);
  if (job && /^\s+run: bun run typecheck\s*$/m.test(job)) cmds.push("bun run typecheck");
  return cmds;
}

function run(root: string, cmd: string[]): boolean {
  const nice = process.platform !== "win32" && Bun.which("nice") ? ["nice", "-n", "10"] : [];
  const p = Bun.spawnSync([...nice, ...cmd], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode === 0) return true;
  const tail = (p.stdout.toString() + p.stderr.toString()).trim().split("\n").slice(-25);
  console.log(`${RED}RED ${cmd.join(" ")} (exit ${p.exitCode})${RESET}\n  ${tail.join("\n  ")}`);
  return false;
}

function main(): number {
  const root = resolve(import.meta.dir, "..");
  const listed = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard"], { cwd: root });
  const untracked = untrackedCode(listed.stdout.toString().split("\n").filter(Boolean));
  if (untracked.length) {
    console.log(
      `${RED}RED: ${untracked.length} untracked code file(s) the gates (git ls-files) cannot see. ` +
        `Commit them, then run again. First: ${untracked.slice(0, 3).join(", ")}${RESET}`,
    );
    return 1;
  }

  let ciYaml: string;
  try {
    ciYaml = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
  } catch (err) {
    console.error(`${RED}cannot read .github/workflows/ci.yml: ${(err as Error).message}${RESET}`);
    return 2;
  }
  const cmds = gateCommands(ciYaml);
  if (!cmds) {
    console.error(`${RED}step "Static guard rails" not found in .github/workflows/ci.yml: nothing measured${RESET}`);
    return 2;
  }

  const red = cmds.filter((c) => !run(root, c.split(" ")));
  let total = cmds.length;

  if (ciYaml.includes("spec-flow check-design-system")) {
    const flow = resolve(root, "node_modules/.bin/spec-flow");
    const help = Bun.which(flow) ? Bun.spawnSync([flow, "--help"], { cwd: root }).stdout.toString() : "";
    if (help.includes("check-design-system")) {
      total++;
      if (!run(root, [flow, "check-design-system"])) red.push("spec-flow check-design-system");
    } else {
      console.log(`${YELLOW}design system: NOT MEASURED, the installed spec-flow has no check-design-system${RESET}`);
    }
  }

  const color = red.length ? RED : GREEN;
  console.log(`${color}gates CI: ${total - red.length}/${total} green${RESET}`);
  console.log("unit tests of the touched files: bun run test:touched");
  return red.length ? 1 : 0;
}

if (import.meta.main) process.exit(main());
