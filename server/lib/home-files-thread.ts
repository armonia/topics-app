/**
 * The home folder is touched from threads of its own, never from the server's loop.
 *
 * The first read of Documents, Desktop or Downloads makes macOS ask the person,
 * and the call does not return until they answer. On 2026-11-18 one such request,
 * left on the screen, held the whole server for four hours. Here it holds one
 * thread: the page is told that macOS is asking, and everything else goes on.
 *
 * Three lanes: a large copy stops neither the browsing nor a new file, a rename or a save.
 */
import { HomeFileError } from "./home-files-path";
import type { HomeDiskAnswer, HomeDiskOp, HomeDiskOps } from "./home-files-disk";

/** Past this a read is waiting for somebody, most likely for the answer to a request of macOS. */
const READ_MS = 2_500;
/** A write is not told "waiting" while it may still happen: it is given the time of a large copy. */
const WRITE_MS = 600_000;
const IDLE_MS = 5 * 60_000;

/** Where the module of the thread lives: next to this file, or at the compiled binary's root. */
export function homeFilesWorkerSpec(moduleUrl: string = import.meta.url, main: string = typeof Bun !== "undefined" ? Bun.main : ""): string {
  if (/\$bunfs|~BUN|%7EBUN/i.test(moduleUrl) || /\$bunfs|~BUN/i.test(main)) return "./lib/home-files-worker.ts";
  return new URL("./home-files-worker.ts", moduleUrl).href;
}

/** The disk has not answered yet: nothing is known about the file. */
export class DiskWaiting extends Error {}

type Releasable = { unref?: () => void };

function lane(spec: () => string) {
  let worker: Worker | null = null;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let last = 0;
  const waiting = new Map<number, (answer: HomeDiskAnswer) => void>();

  const stop = (): void => {
    clearTimeout(idle);
    worker?.terminate();
    worker = null;
  };
  /** The thread is worth its memory for as long as somebody is browsing. */
  const rest = (): void => {
    clearTimeout(idle);
    idle = setTimeout(() => { if (waiting.size === 0) stop(); }, IDLE_MS);
    (idle as unknown as Releasable).unref?.();
  };
  const start = (): Worker => {
    const next = new Worker(spec());
    (next as unknown as Releasable).unref?.();
    next.onmessage = (e: MessageEvent<{ id: number; answer: HomeDiskAnswer }>) => {
      const settle = waiting.get(e.data.id);
      waiting.delete(e.data.id);
      rest();
      settle?.(e.data.answer);
    };
    next.onerror = (e) => {
      const detail = (e as ErrorEvent).message;
      if (worker === next) worker = null;
      for (const settle of waiting.values()) settle({ ok: false, code: "failed", detail });
      waiting.clear();
    };
    return next;
  };

  return {
    ask(op: HomeDiskOp, args: unknown[]): Promise<HomeDiskAnswer> {
      worker ??= start();
      const id = ++last;
      return new Promise((settle) => {
        waiting.set(id, settle);
        worker!.postMessage({ id, op, args });
      });
    },
    stop,
  };
}

const WRITES: ReadonlySet<HomeDiskOp> = new Set(["write", "finish", "dropAside", "create", "move", "copy", "sweepCopies", "restore"]);

export interface HomeDisk {
  run<K extends HomeDiskOp>(op: K, ...args: Parameters<HomeDiskOps[K]>): Promise<ReturnType<HomeDiskOps[K]>>;
  stop(): void;
}

export function createHomeDisk(spec: () => string = homeFilesWorkerSpec, readMs: number = READ_MS): HomeDisk {
  const reads = lane(spec);
  const writes = lane(spec);
  const copies = lane(spec);
  /** The same read asked again while it waits joins the one in the thread, or the page's retries would pile up behind a request. */
  const inFlight = new Map<string, Promise<HomeDiskAnswer>>();

  function ask(op: HomeDiskOp, args: unknown[]): Promise<HomeDiskAnswer> {
    if (op === "copy" || op === "sweepCopies") return copies.ask(op, args);
    if (WRITES.has(op)) return writes.ask(op, args);
    const key = JSON.stringify([op, args]);
    const joined = inFlight.get(key);
    if (joined) return joined;
    const pending = reads.ask(op, args).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
    return pending;
  }

  return {
    async run(op, ...args) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DiskWaiting()), WRITES.has(op) ? WRITE_MS : readMs); });
      try {
        const answer = await Promise.race([ask(op, args), late]);
        if (!answer.ok) throw new HomeFileError(answer.code, answer.detail);
        return answer.value as never;
      } finally { clearTimeout(timer); }
    },
    stop() { reads.stop(); writes.stop(); copies.stop(); },
  };
}
