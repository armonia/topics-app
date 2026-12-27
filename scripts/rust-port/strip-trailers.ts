#!/usr/bin/env bun
/**
 * The history of `base..head` again, without the trailers
 * scripts/check-commit-trailers.sh refuses. Prints the new head; moves no ref.
 *
 *   bun scripts/rust-port/strip-trailers.ts origin/main origin/topics/rust-port
 *
 * Trees, authors, committers and dates stay, so the same input gives the same
 * hashes: after more commits land on the port, run it again and merge the new
 * head, and only the new commits are new.
 */
import { spawnSync } from "node:child_process";

const REFUSED = /^co-authored-by:.*(claude|anthropic|noreply@anthropic\.com)|generated with .*claude code/i;

/**
 * A raw commit object with its parents renamed and the refused lines gone.
 * `null` when nothing changes. A rewritten commit loses its signature, which
 * would no longer verify.
 */
export function cleanCommit(raw: string, renamed: ReadonlyMap<string, string>): string | null {
  const split = raw.indexOf("\n\n");
  const header = raw.slice(0, split).split("\n");
  const lines = raw.slice(split + 2).split("\n");
  const kept = lines.filter((line) => !REFUSED.test(line));
  const moved = header.some((line) => line.startsWith("parent ") && renamed.has(line.slice(7)));
  if (!moved && kept.length === lines.length) return null;
  let signature = false;
  const out: string[] = [];
  for (const line of header) {
    signature = line.startsWith("gpgsig") || (signature && line.startsWith(" "));
    if (signature) continue;
    out.push(line.startsWith("parent ") ? `parent ${renamed.get(line.slice(7)) ?? line.slice(7)}` : line);
  }
  return `${out.join("\n")}\n\n${kept.join("\n").replace(/\n*$/, "\n")}`;
}

function git(args: string[], input?: string): Buffer {
  const res = spawnSync("git", args, { input: input === undefined ? undefined : Buffer.from(input, "latin1"), maxBuffer: 1 << 30 });
  if (res.status !== 0) throw new Error(`git ${args[0]}: ${res.stderr.toString()}`);
  return res.stdout;
}

/** The commit that stands for `head`; `head` itself when nothing was refused. */
export function stripTrailers(base: string, head: string): string {
  const tip = git(["rev-parse", `${head}^{commit}`]).toString().trim();
  const shas = git(["rev-list", "--reverse", "--topo-order", `${base}..${tip}`]).toString().split("\n").filter(Boolean);
  // latin1 keeps every byte of a message as it is.
  const objects = git(["cat-file", "--batch"], `${shas.join("\n")}\n`).toString("latin1");
  const renamed = new Map<string, string>();
  let at = 0;
  for (const sha of shas) {
    const start = objects.indexOf("\n", at) + 1;
    const size = Number(objects.slice(at, start - 1).split(" ")[2]);
    at = start + size + 1;
    const cleaned = cleanCommit(objects.slice(start, start + size), renamed);
    if (cleaned !== null) renamed.set(sha, git(["hash-object", "-t", "commit", "-w", "--stdin"], cleaned).toString().trim());
  }
  return renamed.get(tip) ?? tip;
}

if (import.meta.main) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error("usage: strip-trailers.ts <base> <head>");
    process.exit(2);
  }
  console.log(stripTrailers(base, head));
}
