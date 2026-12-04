/**
 * Installs the preview's WebKit without ever hanging.
 *
 * WHY: `playwright install webkit` was seen to download the whole zip, extract
 * a single file and then sit forever holding `__dirlock` (twice in a row on
 * 04/12; the cards' previews then had no screenshot for hours). So the stock
 * installer gets a short deadline, its whole process group is killed, and the
 * zip is fetched and unpacked with the system tools (`curl` + `ditto`/`unzip`),
 * which is exactly what unblocked the machine by hand.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface RunResult { code: number; out: string; timedOut: boolean }
export type RunFn = (argv: string[], timeoutMs: number) => Promise<RunResult>;

export interface EngineInstallDeps {
  run: RunFn;
  log: (...args: unknown[]) => void;
  /** Deadline of the stock installer. */
  stockTimeoutMs: number;
  /** Deadline of each manual step (download, unpack). */
  stepTimeoutMs: number;
}

/** Spawns argv, kills its whole process group at the deadline, never throws. */
export const defaultRun: RunFn = async (argv, timeoutMs) => {
  try {
    const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", detached: true, timeout: timeoutMs + 5_000, killSignal: "SIGKILL" }); // runtime-dep-ok: bootstrap of the preview's own browser
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-proc.pid, "SIGKILL"); } catch { proc.kill("SIGKILL"); }
    }, timeoutMs);
    const out = new Response(proc.stdout).text().catch(() => "");
    const code = await proc.exited;
    clearTimeout(timer);
    return { code: timedOut ? 124 : code, out: await Promise.race([out, Promise.resolve("")]), timedOut };
  } catch {
    return { code: 127, out: "", timedOut: false }; // tool not present on this machine
  }
};

/** Reads install dir and download urls from `playwright install --dry-run`. */
export function parseDryRun(out: string): { dir: string; urls: string[] } | null {
  const block = out.split(/\n\s*\n/).find((b) => /^WebKit\b/.test(b.trim()));
  if (!block) return null;
  const dir = /Install location:\s*(\S.*)$/m.exec(block)?.[1]?.trim();
  const urls = [...block.matchAll(/Download (?:url|fallback \d+):\s*(\S+)/g)].map((m) => m[1]);
  return dir && urls.length ? { dir, urls } : null;
}

async function manualInstall(playwrightArgv: string[], deps: EngineInstallDeps): Promise<number> {
  const dry = await deps.run([...playwrightArgv, "install", "--dry-run", "webkit"], deps.stepTimeoutMs);
  const plan = parseDryRun(dry.out);
  if (!plan) return 1;
  const tmp = await mkdtemp(join(tmpdir(), "pw-webkit-"));
  try {
    const zip = join(tmp, "webkit.zip");
    let got = false;
    for (const url of plan.urls) {
      const r = await deps.run(["curl", "-fsSL", "--retry", "2", "-o", zip, url], deps.stepTimeoutMs);
      if (r.code === 0) { got = true; break; }
    }
    if (!got) return 1;
    await rm(plan.dir, { recursive: true, force: true });
    await mkdir(plan.dir, { recursive: true });
    const unpack = process.platform === "darwin"
      ? ["ditto", "-x", "-k", zip, plan.dir]
      : ["unzip", "-q", "-o", zip, "-d", plan.dir];
    const u = await deps.run(unpack, deps.stepTimeoutMs);
    if (u.code !== 0) return u.code || 1;
    await writeFile(join(plan.dir, "INSTALLATION_COMPLETE"), "");
    await rm(join(plan.dir, "__dirlock"), { recursive: true, force: true });
    return 0;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function installWebkit(playwrightArgv: string[], deps: EngineInstallDeps): Promise<number> {
  const stock = await deps.run([...playwrightArgv, "install", "webkit"], deps.stockTimeoutMs);
  if (stock.code === 0) return 0;
  deps.log(`[preview] stock WebKit installer ${stock.timedOut ? "hung and was killed" : `failed (exit ${stock.code})`}: unpacking the zip with system tools`);
  const code = await manualInstall(playwrightArgv, deps);
  if (code === 0) deps.log("[preview] WebKit installed with the system extractor");
  return code;
}

