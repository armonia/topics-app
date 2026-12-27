/**
 * THE WALK OF A ROUND, IN A PROCESS OF ITS OWN.
 *
 * A disk has millions of folders. Whatever walks them must not be the server:
 * memory it grew into is memory it keeps. So each round starts this same
 * executable as `disk-round-worker.ts`, which reads and keeps on disk what each
 * folder held, sends back only the trees to show, and ends with the round.
 *
 * What stays here is the watch: it writes changed paths to disk for the next
 * round and remembers next to nothing.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { DiskKeep, NativeDiskWatch, NewScanSession, ScanSession } from "./disk-scanner";
import { loadNativeModule } from "./native-addon";

/** The argv[1] that tells the compiled server binary to be a disk round: see `ai-bridge-daemon-argv.ts`. */
export const DISK_ROUND_FLAG = "--disk-round";

export type RoundRequest =
  | { op: "begin"; keep: DiskKeep | null }
  | { op: "read"; args: Parameters<ScanSession["read"]> }
  | { op: "scan"; args: Parameters<ScanSession["scan"]> };

export interface RoundAnswer {
  value?: unknown;
  round?: { listed: number; reused: number };
  error?: string;
}

function launch(): string[] {
  const script = resolve(import.meta.dir, "disk-round-worker.ts");
  // On disk only in a checkout; the compiled binary embeds it and takes the flag.
  return [process.execPath, existsSync(script) ? script : DISK_ROUND_FLAG];
}

/** One worker: a line asked, a line answered, one at a time. */
function startWorker(keep: DiskKeep | null) {
  const child = Bun.spawn(launch(), { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let held = "";

  async function ask(request: RoundRequest): Promise<RoundAnswer> {
    child.stdin.write(`${JSON.stringify(request)}\n`);
    await child.stdin.flush();
    let end = held.indexOf("\n");
    while (end < 0) {
      const { value, done } = await lines.read();
      if (done) throw new Error(`disk round process ended (exit ${await child.exited})`);
      held += value;
      end = held.indexOf("\n");
    }
    const answer = JSON.parse(held.slice(0, end)) as RoundAnswer;
    held = held.slice(end + 1);
    if (answer.error) throw new Error(answer.error);
    return answer;
  }

  const begun = ask({ op: "begin", keep });
  // Seen by the first request after it, which awaits it.
  begun.catch(() => {});
  return {
    pid: child.pid,
    ask: async (request: RoundRequest) => { await begun; return ask(request); },
    close: () => { void child.stdin.end(); child.kill(); },
  };
}

export function processScanner(stateDir: string, onWorker?: (pid: number) => void): NewScanSession | null {
  const Watch = loadNativeModule()?.DiskWatch;
  if (!Watch) return null;
  return () => {
    let watch: NativeDiskWatch | null = null;
    let watched: string[] = [];
    let keep: DiskKeep | null = null;
    let worker: ReturnType<typeof startWorker> | null = null;
    let round = { listed: 0, reused: 0 };

    async function ask(request: RoundRequest): Promise<unknown> {
      if (!worker) {
        worker = startWorker(keep);
        onWorker?.(worker.pid);
      }
      const answer = await worker.ask(request);
      round = answer.round ?? round;
      return answer.value;
    }

    function close(): void {
      worker?.close();
      worker = null;
    }

    return {
      watch(roots) {
        watch ??= new Watch(stateDir);
        watched = watch.follow(roots);
        return watched.length;
      },
      forget: () => watch?.forget(),
      beginRound() {
        close();
        keep = watch ? { dir: stateDir, changes: watch.handOver(), watched } : null;
        round = { listed: 0, reused: 0 };
      },
      round: () => round,
      read: (...args) => ask({ op: "read", args }) as Promise<boolean>,
      scan: (...args) => ask({ op: "scan", args }) as ReturnType<ScanSession["scan"]>,
      end(completed) {
        if (completed) watch?.usedUp();
        close();
      },
    };
  };
}
