#!/usr/bin/env bun
/**
 * S3 measured against Bun: the time of `git status` and of the file tree on the
 * same repository, and the processes each files and git route starts.
 *
 *   cargo build --release --manifest-path native/server-files/Cargo.toml
 *   scripts/build-native-addon.sh      # Bun is measured as it runs in production
 *   bun run scripts/rust-port/files-bench.ts [repository]
 *
 * With no argument the repository is a copy of this checkout with some files
 * changed. Times are in process: the function Bun calls plus its JSON, against
 * the library's answer to the request. No server is timed on either side.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { startDriver } from "../../native/server-files/driver";
import { filesFixturePaths, filesScenarios, writeFilesFixture } from "../../tests/contract/files-cases";
import { golden } from "../../tests/contract/golden";
import { startTarget } from "../../tests/contract/target";
import { computeGitStatus } from "../../server/lib/git-status";
import { setNativeGitStatusTestOverrides } from "../../server/lib/native-git-status";
import { walkFileTree } from "../../server/lib/file-tree";
import { setNativeFileTreeTestOverrides } from "../../server/lib/native-file-tree";
import { loadNativeModule } from "../../server/lib/native-addon";

const ROOT = resolve(import.meta.dir, "../..");
const ROUNDS = 40;
if (!loadNativeModule()) throw new Error("build the native addon first: scripts/build-native-addon.sh");
setNativeGitStatusTestOverrides({ enabled: true });
setNativeFileTreeTestOverrides({ enabled: true });

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "files-bench-")));

function sample(): string {
  const dir = join(scratch, "repo");
  execFileSync("git", ["clone", "-q", ROOT, dir]);
  const tracked = execFileSync("git", ["ls-files"], { cwd: dir, encoding: "utf8" }).split("\n").filter((f) => /\.(ts|md)$/.test(f));
  for (const file of tracked.filter((_, i) => i % 40 === 0)) appendFileSync(join(dir, file), "\n// changed by the bench\n");
  for (let i = 0; i < 20; i++) writeFileSync(join(dir, `untracked-${i}.txt`), "new\n");
  return dir;
}

const percentile = (values: number[], p: number): number => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]!;
const ms = (values: number[]): string => `${percentile(values, 0.5).toFixed(1)} / ${percentile(values, 0.95).toFixed(1)}`;

async function times(repo: string): Promise<void> {
  const driver = startDriver({ projects: [repo], backups: scratch, uploads: scratch, appData: scratch, mediaDirs: [] });
  const q = encodeURIComponent(repo);
  const routes = [
    { name: "git status", url: `/api/git/status?path=${q}`, bun: async () => computeGitStatus(repo, { fresh: true }) },
    { name: "file tree, depth 3", url: `/api/files?path=${q}&depth=3`, bun: async () => walkFileTree(repo, 3) },
    { name: "file tree, depth 8", url: `/api/files?path=${q}&depth=8`, bun: async () => walkFileTree(repo, 8) },
  ];
  console.log(`repository: ${execFileSync("git", ["ls-files"], { cwd: repo, encoding: "utf8" }).split("\n").length - 1} tracked files, ${ROUNDS} rounds, ms as median / p95`);
  console.log("| call | Bun | Rust | same answer |\n| --- | --- | --- | --- |");
  for (const route of routes) {
    const bun: number[] = [];
    const rust: number[] = [];
    let same = true;
    for (let i = 0; i < ROUNDS + 2; i++) {
      // Alternate who goes first: the disk cache favours the second.
      let theirs = "";
      let ours = "";
      for (const side of i % 2 ? ["bun", "rust"] : ["rust", "bun"]) {
        if (side === "bun") {
          const started = performance.now();
          theirs = JSON.stringify(await route.bun());
          if (i >= 2) bun.push(performance.now() - started);
        } else {
          await driver.invalidate(repo);
          const reply = (await driver.request("GET", route.url))!;
          if (reply.status !== 200) throw new Error(`${route.name}: ${reply.status} ${reply.body}`);
          ours = reply.body.toString();
          if (i >= 2) rust.push(reply.micros / 1000);
        }
      }
      same &&= isDeepStrictEqual(JSON.parse(ours), JSON.parse(theirs));
    }
    console.log(`| ${route.name} | ${ms(bun)} | ${ms(rust)} | ${same ? "yes" : "NO"} |`);
  }
  driver.stop();
}

/** A `git`, `cp` and `grep` that write down that they ran, for both sides. */
function shims(bin: string, log: string): void {
  mkdirSync(bin, { recursive: true });
  for (const name of ["git", "cp", "grep", "xdg-open"]) {
    const real = Bun.which(name) ?? "/bin/true";
    writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> '${log}'\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
}

const count = (log: string): number => (existsSync(log) ? readFileSync(log, "utf8").split("\n").length - 1 : 0);

async function processes(): Promise<void> {
  const target = await startTarget();
  const contract = golden("golden-files.json", () => target);
  writeFilesFixture(target);
  const bunLog = join(scratch, "bun.log");
  shims(join(target.home, ".local/bin"), bunLog);

  const home = join(scratch, "home");
  mkdirSync(home, { recursive: true });
  writeFilesFixture({ home });
  const rustLog = join(scratch, "rust.log");
  const bin = join(scratch, "bin");
  shims(bin, rustLog);
  const driver = startDriver(
    { projects: [filesFixturePaths(home).repo, filesFixturePaths(home).plain], backups: join(scratch, "backups"), uploads: join(scratch, "uploads"), appData: scratch, mediaDirs: [join(scratch, "uploads")] },
    { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_DATA_HOME: join(home, ".local/share"), TZ: "UTC" },
  );

  const theirs = filesScenarios(target, filesFixturePaths(target.home));
  const ours = filesScenarios({ home }, filesFixturePaths(home));
  let bunTotal = 0;
  let rustTotal = 0;
  let compared = 0;
  const more: string[] = [];
  for (const [i, c] of theirs.entries()) {
    const mine = ours[i]!;
    const bunBefore = count(bunLog);
    await contract.answer(c);
    const bun = count(bunLog) - bunBefore;
    const rustBefore = count(rustLog);
    const reply = await driver.request(mine.method, mine.path, mine.headers, mine.body === undefined ? undefined : typeof mine.body === "string" ? mine.body : JSON.stringify(mine.body), mine.form?.());
    if (!reply) continue;
    if (reply.headers["content-type"]?.includes("json")) mine.keep?.(JSON.parse(reply.body.toString()));
    const rust = count(rustLog) - rustBefore;
    compared++;
    bunTotal += bun;
    rustTotal += rust;
    if (rust > bun) more.push(`${mine.method} ${mine.name}: ${bun} -> ${rust}`);
  }
  driver.stop();
  await target.stop();
  console.log(`\nprocesses over the ${compared} cases the library answers: Bun ${bunTotal}, Rust ${rustTotal}; cases with more in Rust: ${more.length}`);
  for (const line of more) console.log(`  ${line}`);
}

try {
  await times(realpathSync(process.argv[2] ?? sample()));
  if (!process.argv[2]) rmSync(join(scratch, "repo"), { recursive: true, force: true });
  await processes();
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
