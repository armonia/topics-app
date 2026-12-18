#!/usr/bin/env bun
/**
 * Offload broker for one machine of the machines table (settings in its offload_config column).
 *   bun run offload:broker plan <machine-id> --waiting N --online N   -> JSON {launch, ssh}
 *   bun run offload:broker run <machine-id> [--waiting N] [--watch MIN] -> starts / drops runners over ssh;
 *     without --waiting the queueCommand of the config counts the queued jobs; --watch repeats it
 *   bun run offload:broker tunnel <machine-id> [--run]                -> ssh argv, or keep it up
 *   bun run offload:broker dms <beat-file> --max-minutes N [--webhook URL]
 * `dms` is the dead man's switch: when the beat file (written by scripts/maintainer.ts on every
 * round) is older than the limit, or missing, it records a system notification in Topics and pushes it to the paired devices
 * (POST <url>/api/notifications; url from --topics-url, env TOPICS_URL, default http://127.0.0.1:3333).
 * `--watch N` repeats the check every N minutes in the foreground (run it under launchd/systemd),
 * `--webhook URL` posts the raw actions elsewhere instead, `--print` only prints them.
 * The data folder is APP_DATA_DIR (default ~/.topics).
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { loopbackFetchOptions, resolveHeavyBase } from "./heavy-slot-client";
import { deadManSwitch } from "./maintainer-core";
import { parseOffloadConfig, parseQueueCount, parseRunnerList, runnersToDrop, runnersToLaunch, sshArgs, tunnelArgs, tunnelBackoff } from "./offload-broker-core";

const [cmd, subject, ...rest] = process.argv.slice(2);
const flag = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);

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
  else {
    // Supervisor: ssh -N exits when the link drops; restart it with a growing pause until stopped.
    let delay = 1;
    for (;;) {
      const startedAt = Date.now();
      const code = await Bun.spawn(args, { stdio: ["ignore", "inherit", "inherit"] }).exited;
      delay = tunnelBackoff(delay, (Date.now() - startedAt) / 1000);
      console.error(`tunnel exited (${code}), restarting in ${delay}s`);
      await Bun.sleep(delay * 1000);
    }
  }
} else if (cmd === "run" && subject) {
  const cfg = loadConfig(subject);
  if (!cfg.commands) {
    console.error(`machine ${subject}: offload_config has no commands`);
    process.exit(2);
  }
  const ssh = async (command: string) => {
    const p = Bun.spawn(sshArgs(cfg, command), { stdout: "pipe", stderr: "inherit" });
    const out = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) throw new Error(`ssh failed: ${command}`);
    return out;
  };
  // Waiting jobs: --waiting wins, else the machine's own queueCommand counts them.
  const waitingJobs = async (): Promise<number> => {
    if (flag("--waiting") !== undefined) return Number(flag("--waiting"));
    if (!cfg.queueCommand) throw new Error("no --waiting and no queueCommand in offload_config");
    const p = Bun.spawn(["sh", "-c", cfg.queueCommand], { stdout: "pipe", stderr: "inherit" });
    const out = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) throw new Error("queueCommand failed");
    return parseQueueCount(out);
  };
  const round = async () => {
    const waiting = await waitingJobs();
    const online = parseRunnerList(await ssh(cfg.commands!.list));
    const launch = runnersToLaunch(waiting, online.length, cfg);
    const active = flag("--active") !== undefined ? flag("--active") !== "0" : waiting > 0;
    const drop = runnersToDrop(online, active);
    for (let i = 0; i < launch; i++) await ssh(cfg.commands!.start);
    for (const id of drop) await ssh(`${cfg.commands!.drop} ${id}`);
    console.log(JSON.stringify({ waiting, launched: launch, dropped: drop }));
  };
  const every = Number(flag("--watch") ?? 0);
  if (!every) await round();
  else {
    for (;;) {
      try {
        await round();
      } catch (e) {
        console.error(`round failed: ${(e as Error).message}`);
      }
      await Bun.sleep(every * 60_000);
    }
  }
} else if (cmd === "dms" && subject) {
  const maxMin = Number(flag("--max-minutes") ?? 30);
  const check = async (): Promise<number> => {
    // A missing beat file is the loudest alarm: the loop never ran, or its folder is gone.
    const ageMin = existsSync(subject) ? (Date.now() - statSync(subject).mtimeMs) / 60_000 : Number.POSITIVE_INFINITY;
    const stateFile = flag("--state-file") ?? `${subject}.alarm`;
    const remindMin = Number(flag("--remind-minutes") ?? 1440);
    const actions = deadManSwitch(ageMin, maxMin);
    // One alarm per outage: a marker file holds the time of the last delivery and is dropped once the beat is fresh again.
    if (!actions.length) {
      rmSync(stateFile, { force: true });
      return 0;
    }
    if (!rest.includes("--print") && existsSync(stateFile) && (Date.now() - statSync(stateFile).mtimeMs) / 60_000 < remindMin) return 0;
    const hook = flag("--webhook") ?? process.env.TOPICS_DMS_WEBHOOK;
    // Topics serves self-signed TLS on loopback: without an explicit url, probe https then http like the heavy-slot client.
    // When the caller names a url or a port the probe must find THAT server: no silent fallback to the default port.
    const explicit = Boolean(flag("--topics-url") ?? process.env.TOPICS_URL ?? process.env.PORT);
    const base = await resolveHeavyBase({ url: flag("--topics-url") ?? process.env.TOPICS_URL, port: process.env.PORT }) ?? (explicit || hook ? null : "https://127.0.0.1:3333");
    if (!base && actions.length && !rest.includes("--print") && !hook) {
      console.error("alarm not delivered: no Topics server answered at the given url or port");
      return 1;
    }
    for (const a of actions) {
      if (rest.includes("--print")) {
        console.log(JSON.stringify(a));
        continue;
      }
      const target = hook ?? `${base}/api/notifications`;
      const body = hook ? a : a.kind === "ask" ? { kind: "system", title: a.title, body: a.why, dedupeKey: a.key, push: true } : null;
      if (!body) continue; // the card action only matters to a webhook that opens cards
      try {
        const res = await fetch(target, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...loopbackFetchOptions(target) });
        if (!res.ok) throw new Error(`answered ${res.status}`);
      } catch (e) {
        console.error(`alarm not delivered to ${target}: ${(e as Error).message}`);
        return 1;
      }
    }
    if (!rest.includes("--print")) {
      // The beat folder may not exist (that is the alarm itself): create it, and never let a state write crash the watcher after the alarm went out.
      try {
        mkdirSync(dirname(stateFile), { recursive: true });
        writeFileSync(stateFile, new Date().toISOString());
      } catch (e) {
        console.error(`alarm state not saved: ${(e as Error).message}`);
      }
    }
    return 0;
  };
  const every = Number(flag("--watch") ?? 0);
  if (!every) process.exit(await check());
  for (;;) {
    await check();
    await Bun.sleep(every * 60_000);
  }
} else {
  console.error("usage: offload-broker.ts plan|run|tunnel <machine-id> ... | dms <beat-file> --max-minutes N");
  process.exit(2);
}
