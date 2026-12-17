#!/usr/bin/env bun
/**
 * Does this pull request touch what the click-to-ink budget measures?
 *
 * The budget (`bun run check:ink`) needs a bundle and a browser, so it runs on a
 * pull request only when the diff can move the numbers: the client source, the
 * probe, the spec, the budget file, this gate or the workflow that runs it. Everything else pays nothing.
 *
 *   bun run scripts/ci-ink-scope.ts --base origin/main   prints `ink=true|false`
 *                                                        (also to $GITHUB_OUTPUT)
 * A diff that cannot be read answers `true`: a doubt measures.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export const INK_INPUTS: readonly RegExp[] = [
  /^client\/src\//,
  /^tests\/e2e\/ink-/,
  /^tests\/e2e\/helpers\/ink\.ts$/,
  /^scripts\/check-ink-latency\.ts$/,
  /^scripts\/ci-ink-scope\.ts$/,
  /^\.github\/workflows\/ci\.yml$/,
];

export function touchesInk(files: readonly string[]): boolean {
  return files.some((f) => INK_INPUTS.some((re) => re.test(f.trim().replace(/^\.\//, ""))));
}

if (import.meta.main) {
  const i = process.argv.indexOf("--base");
  const base = i >= 0 ? process.argv[i + 1] : undefined;
  const diff = base ? spawnSync("git", ["diff", "--name-only", `${base}...HEAD`], { encoding: "utf8" }) : undefined;
  const ink = !diff || diff.status !== 0 ? true : touchesInk(diff.stdout.split("\n").filter(Boolean));
  const line = `ink=${ink}`;
  console.log(line);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
}
