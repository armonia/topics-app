/**
 * One round of the primary's external check (MACHINE-18), run every minute by
 * `deploy/primary/topics-watchdog.timer`. Exit 0 when healthy, 1 when something is missing or wrong,
 * 2 when the check itself cannot run.
 *
 *   bun scripts/primary-watchdog.ts <config.json>
 */
import { readFileSync, writeFileSync } from "fs";
import { alertFor, checkPrimary, parseWatchdogConfig, type AlertMemory } from "../server/lib/primary-watchdog";

const QUERY_TIMEOUT_MS = 10_000;

async function main(configPath: string | undefined): Promise<number> {
  if (!configPath) {
    console.error("usage: bun scripts/primary-watchdog.ts <config.json>");
    return 2;
  }
  const config = parseWatchdogConfig(JSON.parse(readFileSync(configPath, "utf8")));
  const problems = await checkPrimary(config.units, {
    async query() {
      const { token } = JSON.parse(readFileSync(config.stateFile, "utf8")) as { token: string };
      const res = await fetch(config.url, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
        // Loopback with the app's own self-signed certificate.
        tls: { rejectUnauthorized: !/^https:\/\/(127\.0\.0\.1|localhost)[:/]/.test(config.url) },
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    async unitActive(unit) {
      return (await Bun.spawn(["systemctl", "is-active", "--quiet", unit]).exited) === 0;
    },
  });

  const memoryFile = `${configPath}.last`;
  let previous: AlertMemory | null = null;
  try { previous = JSON.parse(readFileSync(memoryFile, "utf8")) as AlertMemory; } catch { /* first round */ }
  const { message, memory } = alertFor(problems, previous, Date.now());
  for (const problem of problems) console.error(`[primary-watchdog] ${problem}`);
  // The memory moves only once the alert left: a failed send is tried again next round.
  if (message && (await Bun.spawn([...config.alert, message], { stdout: "inherit", stderr: "inherit" }).exited) !== 0) {
    console.error("[primary-watchdog] the alert command failed");
    return 2;
  }
  writeFileSync(memoryFile, JSON.stringify(memory));
  return problems.length ? 1 : 0;
}

process.exit(await main(process.argv[2]).catch((err) => {
  console.error(`[primary-watchdog] ${err instanceof Error ? err.message : String(err)}`);
  return 2;
}));
