/**
 * Bot data (shard durations, mutation baseline) goes to `ci-state`, never to main:
 * a push to main resets every group of the merge queue.
 *
 * @covers GATE-36
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "scripts/ci-state-file.sh");
const workflow = (name: string) => readFileSync(join(root, ".github/workflows", name), "utf8");
const tmp = mkdtempSync(join(tmpdir(), "ci-state-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const sh = (cwd: string, args: string[], env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(args, { cwd, env: { ...process.env, RUNNER_TEMP: tmp, GIT_CONFIG_GLOBAL: "/dev/null", ...env } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
};
const git = (cwd: string, ...a: string[]) => sh(cwd, ["git", ...a]).out.trim();

let remote = "";
let clone = "";
let n = 0;
beforeEach(() => {
  n++;
  remote = join(tmp, `remote-${n}.git`);
  clone = join(tmp, `clone-${n}`);
  sh(tmp, ["git", "init", "-q", "--bare", "-b", "main", remote]);
  sh(tmp, ["git", "clone", "-q", remote, clone]);
  git(clone, "config", "user.name", "t");
  git(clone, "config", "user.email", "t@example.com");
  writeFileSync(join(clone, "seed.txt"), "seed");
  git(clone, "add", ".");
  git(clone, "commit", "-qm", "seed");
  git(clone, "push", "-q", "origin", "HEAD:main");
});

const put = (name: string, content: string) => {
  const src = join(tmp, `src-${n}`);
  writeFileSync(src, content);
  return sh(clone, ["bash", script, "put", name, src, "data"]);
};

test("put writes the file on ci-state and leaves main at the same commit", () => {
  const before = git(remote, "rev-parse", "main");
  expect(put("d.json", "{\"a\":1}").code).toBe(0);
  expect(git(remote, "rev-parse", "main")).toBe(before);
  expect(git(remote, "show", "ci-state:d.json")).toBe("{\"a\":1}");
});

test("put with unchanged content makes no commit; changed content makes one", () => {
  put("d.json", "1");
  const first = git(remote, "rev-parse", "ci-state");
  expect(put("d.json", "1").code).toBe(0);
  expect(git(remote, "rev-parse", "ci-state")).toBe(first);
  put("d.json", "2");
  expect(git(remote, "rev-parse", "ci-state")).not.toBe(first);
});

test("get reads from ci-state, and keeps the checkout copy when the branch or file is missing", () => {
  const dest = join(clone, "d.json");
  writeFileSync(dest, "seed-copy");
  expect(sh(clone, ["bash", script, "get", "d.json", dest]).code).toBe(0);
  expect(readFileSync(dest, "utf8")).toBe("seed-copy");
  put("d.json", "from-state");
  sh(clone, ["bash", script, "get", "d.json", dest]);
  expect(readFileSync(dest, "utf8")).toBe("from-state");
  writeFileSync(dest, "seed-copy");
  sh(clone, ["bash", script, "get", "other.json", dest]);
  expect(readFileSync(dest, "utf8")).toBe("seed-copy");
});

test("two files coexist on ci-state", () => {
  put("a.json", "A");
  put("b.json", "B");
  expect(git(remote, "show", "ci-state:a.json")).toBe("A");
  expect(git(remote, "show", "ci-state:b.json")).toBe("B");
});

test("the nightly and the mutation workflows never push main; they use ci-state", () => {
  for (const name of ["e2e-nightly.yml", "mutation.yml"]) {
    const text = workflow(name);
    expect(text).not.toContain("bot-push-main.sh");
    expect(text).not.toMatch(/git push/);
    expect(text).toContain("ci-state-file.sh put");
  }
});

test("every reader of the shard durations takes them from ci-state first", () => {
  expect(workflow("mutation.yml")).toContain("ci-state-file.sh get mutation-baseline.json");
  for (const [name, count] of [["ci.yml", 1], ["e2e-nightly.yml", 2]] as const) {
    expect(workflow(name).split("ci-state-file.sh get e2e-durations.json").length - 1).toBeGreaterThanOrEqual(count);
  }
  // The queue writes its own times and the plan of the next group reads them (GATE-46).
  expect(workflow("ci.yml")).toContain("ci-state-file.sh put e2e-durations-queue.json");
  expect(workflow("ci.yml").split("ci-state-file.sh get e2e-durations-queue.json").length - 1).toBe(2);
});

/** `ci-state` with two commits: a depth 1 fetch of a lone root commit would cut nothing. */
const seedState = () => {
  put("d.json", "1");
  put("d.json", "2");
};
const isShallow = (dir: string) => git(dir, "rev-parse", "--is-shallow-repository");
/** A second clone, the way a person or a CI job gets one. */
const another = (...depth: string[]) => {
  const dir = join(tmp, `other-${n}-${depth.length}-${++others}`);
  sh(tmp, ["git", "clone", "-q", ...depth, pathToFileURL(remote).href, dir]);
  return dir;
};
let others = 0;

type Run = (dir: string, env: Record<string, string>) => { code: number; out: string };
const commitScript = (name: string, state: string): Run => (dir, env) => {
  // The merge itself is another test's subject: a stand-in writes the state file.
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "events"), { recursive: true });
  writeFileSync(join(dir, "events/one.json"), "{}");
  writeFileSync(join(dir, `scripts/${name}.ts`), `await Bun.write(process.argv[process.argv.indexOf("--state") + 1], "${state}");`);
  return sh(dir, ["bash", join(root, `scripts/${name}-commit.sh`), "events", "sha", "url"], {
    QUARANTINE_GIT_NAME: "t",
    QUARANTINE_GIT_EMAIL: "t@example.com",
    ...env,
  });
};
const runners: [string, Run][] = [
  ["ci-state-file.sh get", (dir, env) => sh(dir, ["bash", script, "get", "d.json", join(dir, "d.json")], env)],
  [
    "ci-state-file.sh put",
    (dir, env) => {
      writeFileSync(join(dir, "src.json"), "3");
      return sh(dir, ["bash", script, "put", "d.json", join(dir, "src.json"), "data"], env);
    },
  ],
  ["ci-quarantine-commit.sh", commitScript("ci-quarantine", "q")],
  ["e2e-shadow-commit.sh", commitScript("e2e-shadow", "s")],
];

test.each(runners)("%s leaves a full clone full outside CI", (_name, run) => {
  seedState();
  const full = another();
  const r = run(full, { CI: "" });
  expect(r.code, r.out).toBe(0);
  expect(isShallow(full)).toBe("false");
});

test.each(runners)("%s still works in CI on a short clone", (_name, run) => {
  seedState();
  const short = another("--depth=1");
  expect(isShallow(short)).toBe("true");
  const r = run(short, { CI: "true" });
  expect(r.code, r.out).toBe(0);
});
