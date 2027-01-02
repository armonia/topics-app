#!/usr/bin/env bun
/**
 * `bun run primary switch <machine> [--drain-minutes N]`: hands the primary of
 * this computer over to a paired machine (track T4 of
 * `openspec/changes/nodo-principale-a-mano`). The work happens in the running
 * server (`POST /__daemon/primary-switch`); this prints its report.
 * Exit 0 switched, 1 refused (nothing changed), 2 uncertain (this server stays
 * fenced and is no longer the primary: check the other computer), 3 switched
 * with a warning (the new primary runs, but something it needs did not come
 * back, such as its DB replica: the warning says what), 64 bad usage.
 *
 * `bun run primary reclaim`: after an uncertain switch, and only once the other
 * computer is known NOT to have taken over, makes this server the primary again
 * at a higher epoch and restarts it (`POST /__daemon/primary-reclaim`).
 * Exit 0 reclaimed, 1 refused.
 *
 * `bun run primary claim [--force]`: on a node, when the primary died without
 * warning, takes the primary over from the last replica of its DB (track T9,
 * `POST /__daemon/primary-claim`). `--force` claims even though the primary
 * called this node in the last ten minutes, or never called it since this
 * node started. Exit 0 claimed, 1 refused, 3 claimed with a warning (the
 * channels command failed: the warning says what).
 *
 * `bun run primary release`: a primary back from being away waits for one of
 * its nodes to answer before it writes; when the nodes are gone for good, this
 * ends the wait by hand (`POST /__daemon/primary-release`). Exit 0 released,
 * 1 not waiting.
 *
 * The Rust server takes these commands only with the person's signature (their
 * passkey, or a key an administrator installed), which this script cannot make: the refusal says so, and the Topics app does them
 * (tray, "Nodo principale"; the banner for the wait). `claim` first prints how
 * old the copy is and what it lacks (`POST /__daemon/primary-claim-preview`).
 */
import { readState } from "./lib/state/daemon-state";

const [command, machine, ...rest] = process.argv.slice(2);
if (!(command === "switch" && machine) && command !== "reclaim" && command !== "claim" && command !== "release") {
  console.error("usage: bun run primary switch <machine id, name or hostname> [--drain-minutes N]\n       bun run primary reclaim\n       bun run primary claim [--force]\n       bun run primary release");
  process.exit(64);
}
const at = rest.indexOf("--drain-minutes");
const minutes = at >= 0 ? Number(rest[at + 1]) : NaN;
const state = readState();
if (!state) {
  console.error("no running Topics server found on this computer");
  process.exit(1);
}

async function post(path: string, body: unknown): Promise<Response> {
  let lastError = "";
  // The server answers TLS or plain HTTP depending on its certificates, as `server-watch.sh` tries.
  for (const scheme of ["https", "http"]) {
    try {
      return await fetch(`${scheme}://127.0.0.1:${state!.port}/__daemon/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${state!.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        tls: { rejectUnauthorized: false },
      } as RequestInit);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  console.error(`the server did not answer: ${lastError}`);
  process.exit(1);
}

if (command === "claim") {
  // What the copy would bring, before it is taken. A server without the preview answers something else.
  const preview = await (await post("primary-claim-preview", {})).json().catch(() => null) as Record<string, unknown> | null;
  if (preview?.outcome === "preview") {
    console.log(`newest write in the copy: ${preview.newestWrite ?? "unknown"}${preview.stale ? " (more than a day old)" : ""}`);
    console.log(`not in the copy: ${(preview.notInTheCopy as string[]).join(", ")}`);
    if (preview.warning) console.log(`warning: ${preview.warning}`);
  }
}
const res = await post(`primary-${command}`, command === "switch"
  ? { machine, ...(Number.isFinite(minutes) ? { drainTimeoutMs: minutes * 60_000 } : {}) }
  : command === "claim" ? { force: [machine, ...rest].includes("--force") } : {});
const report = await res.json().catch(() => null) as Record<string, unknown> | null;
if (!report) {
  console.error(`unreadable answer, HTTP ${res.status}`);
  process.exit(1);
}
if (report.code === "person_only") {
  console.error(`refused: ${report.error}\nThis takes your signature: do it from the Topics app on this computer.`);
  process.exit(1);
}
if (command === "reclaim") {
  console.log(report.ok ? `reclaimed at epoch ${report.epoch}: restarting as the primary` : `refused: ${report.error}`);
  process.exit(report.ok ? 0 : 1);
}
if (command === "release") {
  console.log(report.ok ? "released: this server writes as the primary" : `refused: ${report.error}`);
  process.exit(report.ok ? 0 : 1);
}
if (command === "claim") {
  for (const key of ["outcome", "code", "error", "epoch", "counts", "newestWrite", "lastHeardFromPrimary"]) {
    if (report[key] !== undefined) console.log(`${key}: ${typeof report[key] === "object" ? JSON.stringify(report[key]) : report[key]}`);
  }
  if (report.ok && report.warning) {
    console.error(`WARNING: ${report.warning}`);
    process.exit(3);
  }
  process.exit(report.ok ? 0 : 1);
}
for (const key of ["outcome", "step", "error", "epoch", "counts", "parked", "files", "transcripts", "bytes"]) {
  if (report[key] !== undefined) console.log(`${key}: ${typeof report[key] === "object" ? JSON.stringify(report[key]) : report[key]}`);
}
if (report.outcome === "switched" && report.warning) {
  // On stderr and with its own exit code: a new primary without its replica must not read as a clean switch.
  console.error(`WARNING: ${report.warning}`);
  process.exit(3);
}
process.exit(report.outcome === "switched" ? 0 : report.outcome === "uncertain" ? 2 : 1);
