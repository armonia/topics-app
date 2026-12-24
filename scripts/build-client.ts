#!/usr/bin/env bun
/**
 * Build the client WITHOUT ever leaving `public/` empty.
 *
 * `vite build` runs with `emptyOutDir`: it wipes first and writes after. On
 * 29/08, after three back-to-back lands, it died between the two (the server
 * restarted at 04:37, which a land itself can trigger) and `public/` stayed
 * wiped: `assets/` empty, `index.html` gone. Everything else was green - clean
 * tree, no build running, no error anywhere - and the only broken thing was
 * what people see.
 *
 * So the build never writes into the directory it is serving from: vite builds
 * into a private staging dir, the result is VERIFIED there, and only a whole
 * bundle gets published (see `build-client-publish.ts` for the flip). A build
 * that dies at any point leaves the previous bundle exactly where it was.
 *
 * Usage:
 *   bun run build:client                 build and publish to public/
 *   bun run build:client --out <dir>     build THERE and leave public/ alone
 *                                        (what TOPICS_E2E_BUNDLE_DIR wants)
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { mismatchedPrecompressedSiblings, missingBundleAssets } from "../server/lib/client-bundle";
import { isInsideDir } from "../server/lib/path-containment";
import { realPathForNewEntry } from "../server/lib/real-path";
import { publishBundle } from "./build-client-publish";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLIENT_DIR = join(REPO_ROOT, "client");
const PUBLIC_DIR = join(REPO_ROOT, "public");
const STAGING_ROOT = join(REPO_ROOT, ".build-client");

function fail(msg: string): never {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

/**
 * A process killed from outside (SIGKILL: the memory ceiling of a CI slice) has no exit status. Reported
 * as "exit 1" it read like a broken build (merge group of #5344, 24/12: vite died while rendering, no
 * error printed, and the group went red). It says so, and gets one more try.
 */
function run(cmd: string[], cwd: string): number {
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync(cmd[0], cmd.slice(1), { cwd, stdio: "inherit", env: process.env });
    if (r.status !== null) return r.status;
    console.error(`! ${cmd.slice(1, 3).join(" ")} was killed (${r.signal ?? r.error?.message ?? "no status"}), attempt ${attempt} of 2`);
    if (r.signal !== "SIGKILL" || attempt === 2) return 1;
  }
}

function buildInto(outDir: string): void {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  // `tsc -b` first, exactly as client/package.json did: a type error must stop
  // the build before anything is published. Both binaries are launched THROUGH
  // BUN: their shebang says `node`, and the node on this machine can be older
  // than what vite requires (measured here: node 18, and the build died on
  // `crypto.hash is not a function`). The compiler is TypeScript 7 (native), installed
  // as the `typescript7` alias: `typescript` stays on 5.9 because typescript-eslint
  // wants a version below 6.1.
  const tsc = run(["bun", join(CLIENT_DIR, "node_modules", "typescript7", "bin", "tsc"), "-b"], CLIENT_DIR);
  if (tsc !== 0) fail(`tsc -b failed (exit ${tsc}) - public/ untouched.`);
  // `--emptyOutDir` is the confirmation vite wants for an outDir outside its
  // root. It empties the STAGING dir, which is ours and already empty.
  const vite = run(
    ["bun", join(CLIENT_DIR, "node_modules", ".bin", "vite"), "build", "--outDir", outDir, "--emptyOutDir"],
    CLIENT_DIR,
  );
  if (vite !== 0) fail(`vite build failed (exit ${vite}) - public/ untouched.`);
  // Exit code 0 is not the artifact. This is the check the land was missing.
  const missing = missingBundleAssets(outDir);
  if (missing.length > 0) {
    fail(`the build ended 0 but produced no servable bundle (${missing.slice(0, 5).join(", ")}) - public/ untouched.`);
  }
  // The compressed half of the bundle is the half most clients actually get,
  // and a sibling that decodes to something else is invisible from the sizes.
  const mismatched = mismatchedPrecompressedSiblings(join(outDir, "assets"));
  if (mismatched.length > 0) {
    fail(`precompressed siblings do not match their asset (${mismatched.slice(0, 5).join(", ")}) - public/ untouched.`);
  }
}

function main(): void {
  const argv = process.argv.slice(2);
  let outside: string | null = null;
  if (argv.length > 0) {
    if (argv.length !== 2 || argv[0] !== "--out" || !argv[1].trim() || argv[1].startsWith("-")) {
      fail("Usage: build:client [--out <directory outside the checkout>]");
    }
    outside = resolve(argv[1]);
    // buildInto empties its destination. An omitted value used to resolve to
    // cwd and erase the checkout before the compiler could report an error.
    // Existing symlink parents matter even when the output does not exist yet.
    const target = realPathForNewEntry(outside);
    const repo = realpathSync(REPO_ROOT);
    if (target === null || isInsideDir(repo, target) || isInsideDir(target, repo)) {
      fail("--out must point outside the checkout and its ancestors. Omit --out to publish to public/ safely.");
    }
  }

  if (outside) {
    buildInto(outside);
    console.log(`✓ bundle built in ${outside} (public/ untouched)`);
    return;
  }

  mkdirSync(STAGING_ROOT, { recursive: true });
  markStagingRoot();
  // One staging dir per run: two builds in the same checkout must never write
  // into the same directory.
  const staging = join(STAGING_ROOT, `${process.pid}-${Date.now()}`);
  try {
    buildInto(staging);
    const res = publishBundle(staging, PUBLIC_DIR);
    if (res.broken) fail(`published bundle incomplete: ${res.broken}`);
    if (res.swept > 0) console.log(`  swept ${res.swept} stale asset${res.swept === 1 ? "" : "s"}`);
    const rev = readFileSync(join(PUBLIC_DIR, "index.html"), "utf8").match(/\/assets\/(index-[^"]+\.js)/)?.[1];
    console.log(`✓ client published to public/${rev ? ` (${rev})` : ""}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** A marker file makes `.build-client/` self-explanatory in a listing. */
function markStagingRoot(): void {
  const readme = join(STAGING_ROOT, "README");
  if (existsSync(readme)) return;
  try {
    writeFileSync(readme, "Staging dir of `bun run build:client`. Safe to delete.\n");
  } catch {
    // Cosmetic only.
  }
}

main();
