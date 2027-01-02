#!/usr/bin/env bun
/**
 * A change to the Bun server comes with its twin in Rust.
 *
 * The Rust server (`native/`, `server-rs/`) is the one that answers; Bun is the
 * fallback. Four times a field reached Bun alone and nothing showed it (b8a6da35,
 * fe0a5695, 53c42765, fb4d6338): the parity test only sees what it sends. So a
 * change that touches production code under `server/` and no `.rs` file is red,
 * unless a commit of it says why Rust does not need it, on a line of its own:
 *
 *   Bun-only: <reason>
 *
 * (what Rust does not do: scripts, a sidecar of the installed app). The line lives
 * in a commit, like `Req:`, never in the PR body: a merge group has no body, and
 * the squash message keeps the commit messages.
 *
 * DELETE THIS GATE (script, step in ci.yml, package.json entry) once Bun is no
 * longer the fallback server.
 *
 * Usage: check-rust-twin.ts <base> [head=HEAD]
 */
const CODE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const NOT_PRODUCTION = [
  /\.(?:test|spec|e2e)\.[^/]+$/,
  /(?:^|\/)(?:__tests__|__mocks__|__snapshots__|__fixtures__|fixtures)\//,
  /(?:\.fixture|\.testkit|\.harness|-harness|-fixture|-test-support|-test-helpers)\.[^/]+$/,
  /(?:^|\/)(?:fake-[^/]+|test-schema\.ts|tasks-test-db\.ts|test-node-bin\.ts)$/,
  /^server\/db\/(?:migrations\/|migrations-embedded\.ts$)/,
];
/** A line of its own with a reason after it; the same words inside a sentence are not one. */
const BUN_ONLY = /^Bun-only:[ \t]*\S.*$/m;

export function isBunProduction(path: string): boolean {
  return (path.startsWith("server/") || path.startsWith("runtime/")) && CODE.test(path) && !NOT_PRODUCTION.some((re) => re.test(path));
}

export function isRustTwin(path: string): boolean {
  return /^(?:native|server-rs)\/.*\.rs$/.test(path);
}

/** The Bun files that have no twin in this change: empty when a `.rs` file changed too. */
export function missingTwins(changed: string[]): string[] {
  return changed.some(isRustTwin) ? [] : changed.filter(isBunProduction);
}

export function declaresBunOnly(messages: string[]): boolean {
  return messages.some((m) => BUN_ONLY.test(m));
}

function git(root: string, args: string[], okCodes = [0]): string {
  // `env` passed explicitly: Bun.spawnSync does not hand down variables set at runtime.
  const r = Bun.spawnSync(["git", ...args], { cwd: root, env: process.env });
  // A range git cannot read is a failure of the gate, never a green.
  if (!okCodes.includes(r.exitCode)) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

const RUST_TEST = /(?:^|\/)(?:tests?|bin)(?:\/|\.rs$)|_tests?\.rs$/;

/**
 * Where the twin of a Bun file is: the Rust files that cite it in their comments,
 * else the ones laid out like it (`routes/fork.ts` and `sessions/fork.rs`).
 */
function twinsOf(root: string, head: string, path: string): string[] {
  const parts = path.split("/");
  for (const needle of [path, parts.slice(-2).join("/"), parts[parts.length - 1]]) {
    const out = git(root, ["grep", "-l", "-F", "-e", needle, head, "--", "native/*.rs", "server-rs/*.rs"], [0, 1]);
    const files = out.split("\n").filter(Boolean).map((l) => l.slice(head.length + 1));
    const sources = files.filter((f) => !RUST_TEST.test(f));
    if (sources.length) return sources.slice(0, 3);
  }
  const [dir = "", file = ""] = parts.slice(-2).map((p) => p.replace(/\.[^.]+$/, "").replaceAll("-", "_"));
  const rust = git(root, ["ls-tree", "-r", "--name-only", head, "--", "native", "server-rs"]).split("\n");
  const named = rust.filter((f) => f.endsWith(`/${file}.rs`) && !RUST_TEST.test(f));
  const inSameDir = named.filter((f) => f.endsWith(`/${dir}/${file}.rs`));
  return (inSameDir.length ? inSameDir : named).slice(0, 3);
}

export function check(root: string, base: string, head: string): { code: 0 | 1; report: string } {
  const changed = git(root, ["diff", "--name-only", "--no-renames", `${base}...${head}`]).split("\n").filter(Boolean);
  const missing = missingTwins(changed);
  if (!missing.length) return { code: 0, report: "rust twin: nothing to report" };
  const messages = git(root, ["log", "--no-merges", "--format=%B%x00", `${base}..${head}`]).split("\0").map((m) => m.trim());
  if (declaresBunOnly(messages)) return { code: 0, report: `rust twin: ${missing.length} Bun file(s), declared Bun-only` };
  const lines = missing.map((path) => {
    const twins = twinsOf(root, head, path);
    return `  ${path}\n    twin: ${twins.length ? twins.join(", ") : "no Rust file cites it, look in native/server-*/ and server-rs/src/"}`;
  });
  const report = [
    `::error title=Rust twin::${missing.length} file(s) of the Bun server changed and no .rs file in native/ or server-rs/ did.`,
    "The Rust server is the one that answers: port the change there.",
    ...lines,
    "If Rust does not do this (a script, a sidecar of the installed app), say why on a line of its own in a commit:",
    "  Bun-only: <reason>",
  ].join("\n");
  return { code: 1, report };
}

if (import.meta.main) {
  const [base, head = "HEAD"] = process.argv.slice(2);
  if (!base) {
    console.error("usage: check-rust-twin.ts <base> [head]");
    process.exit(2);
  }
  const { code, report } = check(process.cwd(), base, head);
  console.log(report);
  process.exit(code);
}
