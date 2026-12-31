/** Talks to `src/bin/driver_history.rs`. What the Rust modules ask of other cards is answered by the real functions of Bun. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ensureBranchOnOrigin, isPlainBranchName } from "../../../server/services/branch-on-origin";
import { branchContentIsOnMain, branchExistsInRepo, branchStatusFromRepo, commitIsAncestor, commitStatusFromRepo, filterUniqueSourceFiles, publishedMainRef } from "../../../scripts/lib/git/branch-status";
import { changeUndoneOn } from "../../../scripts/lib/git/change-undone";
import { cardTag } from "../../../server/services/ci-supersede";
import { excludeStdin, listOwnCommits } from "../../../scripts/lib/git/own-commits";
import { conflictedFiles } from "../../../server/services/scheduled-review-inspect";
import { landedMergeRange } from "../../../server/services/task-diff-range";
import { isOwnGitRoot } from "../../../scripts/lib/git/git-own-root";

export const DRIVER = process.env.TOPICS_LANDING_HISTORY_DRIVER ?? join(
  process.env.CARGO_TARGET_DIR ?? join(import.meta.dir, "../target"),
  "release", process.platform === "win32" ? "driver_history.exe" : "driver_history");

export type Answers = Record<string, (...args: any[]) => unknown>;

const NEIGHBOURS: Answers = {
  ownCommits: (repo, branch, mainRef) => listOwnCommits(repo, branch, { mainRef }),
  commitIsAncestor,
  commitStatus: commitStatusFromRepo,
  branchIsMerged: async (repo, branch) => (await branchStatusFromRepo(repo, branch)) === "merged",
  branchExists: branchExistsInRepo,
  publishedMainRef: (repo) => publishedMainRef(repo),
  changeUndoneOn: (repo, base, tip, mainRef) => changeUndoneOn(repo, base, tip, mainRef),
  landedMergeRange: async (repo, id, mainRef) => (await landedMergeRange(repo, id, { mainRef }))?.range ?? null,
  branchContentIsOnMain: (repo, branch, mainRef) => branchContentIsOnMain(repo, branch, mainRef),
  isOwnGitRoot: (dir) => isOwnGitRoot(dir),
  uniqueSourceFiles: filterUniqueSourceFiles,
  excludeStdin,
  cardTag,
  conflictedFiles,
  isPlainBranchName,
  ensureOnOrigin: (repo, branch) => ensureBranchOnOrigin(repo, branch),
};

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-landing/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: process.env, stdio: ["pipe", "pipe", "inherit"] });
  const lines: string[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  createInterface({ input: child.stdout! })
    .on("line", (line) => { lines.push(line); wake?.(); })
    .on("close", () => { closed = true; wake?.(); });
  const next = async (): Promise<string> => {
    while (lines.length === 0) {
      if (closed) throw new Error("the driver died: its stderr is above");
      await new Promise<void>((done) => { wake = done; });
    }
    return lines.shift()!;
  };
  const send = (message: unknown) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  return {
    async ask<T = any>(fn: string, args: object, own: Answers = {}): Promise<T> {
      send({ fn, args });
      for (;;) {
        const message = JSON.parse(await next()) as { result?: T; call?: string; args?: unknown[] };
        if (!message.call) return message.result as T;
        const answer = own[message.call] ?? NEIGHBOURS[message.call];
        if (!answer) { send({ error: `nobody answers ${message.call}` }); continue; }
        try { send({ value: (await answer(...message.args!)) ?? null }); }
        catch (error) { send({ error: error instanceof Error ? error.message : String(error) }); }
      }
    },
    stop: () => void child.stdin!.end(),
  };
}
