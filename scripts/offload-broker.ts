#!/usr/bin/env bun
/**
 * Offload broker for one machine of the machines table (settings in its offload_config column).
 *   bun run offload:broker plan <machine-id> --waiting N --online N   -> JSON {launch, ssh}
 *   bun run offload:broker tunnel <machine-id> [--run]                -> ssh argv, or keep it up
 *   bun run offload:broker dms <beat-file> --max-minutes N [--webhook URL]
 * `dms` is the dead man's switch: when the beat file is older than the limit it POSTs the
 * actions as JSON to the webhook (env TOPICS_DMS_WEBHOOK), or prints them with no webhook.
 * The data folder is APP_DATA_DIR (default ~/.topics).
 */
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { deadManSwitch } from "./maintainer-core";
import { parseOffloadConfig, runnersToLaunch, sshArgs, tunnelArgs } from "./offload-broker-core";

const [cmd, subject, ...rest] = process.argv.slice(2);
const flag = (name: string) => rest[rest.indexOf(name) + 1];

function loadConfig(machineId: string) {
  const dataDir = process.env.APP_DATA_DIR ?? join(homedir(), ".topics");
  const db = new Database(join(dataDir, "topics.db"), { readonly: true });
  const row = db.query("SELECT offload_config FROM machines WHERE id = ?").get(machineId) as { offload_config: string | null } | null;
  db.close();
  const cfg = parseOffloadConfig(row?.offload_config);
  if (!cfg) {
    console.error(`machine ${machineId}: no valid offload_config`);
    process.exit(2);
  }
  return cfg;
}

if (cmd === "plan" && subject) {
  const cfg = loadConfig(subject);
  const launch = runnersToLaunch(Number(flag("--waiting") ?? 0), Number(flag("--online") ?? 0), cfg);
  console.log(JSON.stringify({ launch, ssh: sshArgs(cfg, "true") }));
} else if (cmd === "tunnel" && subject) {
  const args = tunnelArgs(loadConfig(subject));
  if (!args) {
    console.error("no tunnel configured");
    process.exit(2);
  }
  if (!rest.includes("--run")) console.log(JSON.stringify(args));
  else process.exit((await Bun.spawn(args, { stdio: ["ignore", "inherit", "inherit"] }).exited) ?? 1);
} else if (cmd === "dms" && subject) {
  if (!existsSync(subject)) {
    console.error(`no beat file: ${subject}`);
    process.exit(2);
  }
  const ageMin = (Date.now() - statSync(subject).mtimeMs) / 60_000;
  const actions = deadManSwitch(ageMin, Number(flag("--max-minutes") ?? 30));
  const hook = flag("--webhook") ?? process.env.TOPICS_DMS_WEBHOOK;
  for (const a of actions) {
    if (!hook) console.log(JSON.stringify(a));
    else {
      const res = await fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(a) });
      if (!res.ok) {
        console.error(`webhook answered ${res.status}`);
        process.exit(1);
      }
    }
  }
} else {
  console.error("usage: offload-broker.ts plan|tunnel <machine-id> ... | dms <beat-file> --max-minutes N");
  process.exit(2);
}
