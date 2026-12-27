/**
 * How many contract cases pass on the Rust server alone, slice by slice: the
 * counter of the whole migration.
 *
 *   cargo build --release --manifest-path server-rs/Cargo.toml
 *   bun tests/contract/solo-count.ts            # every slice, `ws` and the other files
 *   bun tests/contract/solo-count.ts s6 ws      # only these
 *
 * Every entry runs in a `bun test` of its own, so a hang or a crash costs one line.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const binary = join(root, "server-rs/target/release/topics-server-rs");
const command = process.env.TOPICS_CONTRACT_SERVER_CMD ?? JSON.stringify(["env", "TOPICS_RUST_SOLO=1", binary]);
if (!process.env.TOPICS_CONTRACT_SERVER_CMD && !existsSync(binary)) throw new Error(`build it first: ${binary} is missing`);

const slices = readdirSync(join(import.meta.dir, "slices")).filter((f) => f.endsWith(".ts")).map((f) => f.slice(0, -3)).sort();
const others = readdirSync(import.meta.dir).filter((f) => f.endsWith(".test.ts") && f !== "slices.test.ts").map((f) => f.slice(0, -8)).sort();
const only = process.argv.slice(2);
const wanted = [...slices, ...others].filter((id) => !only.length || only.includes(id));

let passed = 0;
let failed = 0;
let unfinished = 0;
for (const id of wanted) {
  const slice = slices.includes(id);
  const file = slice ? "./tests/contract/slices.test.ts" : `./tests/contract/${id}.test.ts`;
  const run = spawnSync(process.execPath, ["test", file], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, TOPICS_CONTRACT_SERVER_CMD: command, ...(slice ? { TOPICS_CONTRACT_SLICE: id } : {}) },
    timeout: 900_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  const output = `${run.stdout}${run.stderr}`;
  const count = (word: string) => Number(output.match(new RegExp(`^\\s*(\\d+) ${word}$`, "m"))?.[1] ?? 0);
  const [ok, ko, skipped] = [count("pass"), count("fail"), count("skip")];
  passed += ok;
  failed += ko;
  if (run.signal || ok + ko === 0) unfinished += 1;
  const note = run.signal ? `  (stopped: ${run.signal})` : ok + ko === 0 ? "  (did not run)" : skipped ? `  (${skipped} skipped)` : "";
  console.log(`${id.padEnd(12)} ${String(ok).padStart(4)} / ${String(ok + ko).padEnd(4)}${note}`);
  // A red that does not come back on its own can only be read here.
  if (ko) console.log(output.trimEnd().split("\n").filter((line) => !line.startsWith("(pass)")).slice(-80).join("\n"));
}
console.log(`${"total".padEnd(12)} ${String(passed).padStart(4)} / ${passed + failed}`);
// An entry that was stopped or never ran is not green: it would hide its cases from the total.
if (failed || unfinished) process.exitCode = 1;
