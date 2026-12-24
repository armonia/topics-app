/**
 * A copy of the Bun voice module in a scratch folder, with `call.ts` and
 * `bridge.ts` replaced by the recorder, and the tapes its tests leave behind.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "../../..");
const SOURCE = join(REPO, "server/services/voice-call");

export interface Recorded {
  kind: "call" | "bridge";
  label: string;
  entries: any[];
  outcome: unknown;
}

/** `tests` = the module's own tests; `errors` = the failures; `fuzz` = the random calls. */
export function buildTree(root: string, what: "tests" | "errors" | "fuzz"): Recorded[] {
  const module = join(root, what, "services/voice-call");
  const lib = join(root, what, "lib");
  cpSync(SOURCE, module, { recursive: true });
  mkdirSync(lib, { recursive: true });
  for (const name of ["device-time-zone", "ws-upgrade"]) {
    writeFileSync(join(lib, `${name}.ts`), `export * from ${JSON.stringify(join(REPO, "server/lib", name))};\n`);
  }
  for (const name of ["call", "bridge"]) renameSync(join(module, `${name}.ts`), join(module, `${name}.real.ts`));
  cpSync(join(import.meta.dir, "recorder.ts"), join(module, "recorder.ts"));
  cpSync(join(import.meta.dir, "recorder-hash.ts"), join(module, "recorder-hash.ts"));
  cpSync(join(import.meta.dir, "preload.ts"), join(module, "preload.ts"));
  writeFileSync(join(module, "call.ts"), 'export * from "./call.real";\nexport { Call } from "./recorder";\n');
  writeFileSync(join(module, "bridge.ts"), 'export * from "./bridge.real";\nexport { VoiceBridgeSession } from "./recorder";\n');

  let files = ["call.test.ts", "bridge.test.ts"];
  if (what !== "tests") {
    cpSync(join(import.meta.dir, `${what}.ts`), join(module, `${what}.test.ts`));
    files = [`${what}.test.ts`];
  }
  const tapes = join(root, `${what}.json`);
  const run = spawnSync(
    process.execPath,
    ["test", "--preload", join(module, "preload.ts"), ...files.map((f) => join(module, f))],
    { cwd: join(root, what), env: { ...process.env, VOICE_TAPES: tapes, TOPICS_HOME: join(root, "home") }, encoding: "utf8" },
  );
  if (run.status !== 0) throw new Error(`the recorded Bun run failed (${run.status}):\n${run.stdout}\n${run.stderr}`);
  return JSON.parse(readFileSync(tapes, "utf8")) as Recorded[];
}
