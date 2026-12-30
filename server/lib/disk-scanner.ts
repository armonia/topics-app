/**
 * The Rust scanner of `native/disk`, as the server calls it. A round runs in a
 * process of its own (`disk-round-child.ts`), which ends with it: a disk holds
 * millions of folders, and nothing about them stays in the server. The server
 * only watches for changes, and reads the trees the process sends back.
 *
 * Null where the native module is not built.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadNativeModule } from "./native-addon";

export interface ScannedNode {
  name: string;
  dir: boolean;
  bytes: number;
  reclaim: number;
  files: number;
  unreadable: number;
  children: ScannedNode[];
  /** How many files and folders are not among `children`, and what they weigh. */
  restCount?: number;
  restBytes?: number;
}

export interface RoundPlan {
  roots: Array<{ path: string; exclude: string[]; /** Every change since the state was written was watched. */ reuse: boolean }>;
  /** Folders not to enter, said as unreadable: a path, or `*suffix` of a name. */
  closed: string[];
  depth: number;
  top: number;
  /** Folder of what the next round reads instead of the disk. */
  state?: string;
  /** File of what changed since, written by `DiskWatch.take`. */
  marks?: string;
  /** When the round this one takes up again began, in milliseconds: what that one had read stands. */
  since?: number;
}

export interface DiskStep {
  finished: Array<{ index: number; node?: ScannedNode }>;
  done: boolean;
  listed: number;
  reused: number;
}

/** The native round, as the process of a round drives it. */
export interface NativeDiskRound {
  step: (millis: number) => DiskStep;
}

export interface DiskWatch {
  /** Follows changes under these folders and no other; returns how many trees are watched. */
  follow: (roots: string[]) => number;
  covers: (path: string) => boolean;
  /** Writes what the round starting now must read again. */
  take: (file: string) => void;
  /** That round finished: its marks are forgotten. */
  done: () => void;
}

export interface RoundEvents {
  /** A root read whole, by its place in the plan; null when it cannot be read. */
  root: (index: number, node: ScannedNode | null) => void;
  /** Between two slices of the walk: false ends the round. */
  between: () => Promise<boolean>;
}

/** True when the round reached its end, false when it was ended between two slices. */
export type RunRound = (plan: RoundPlan, on: RoundEvents) => Promise<boolean>;

/** The argument that makes the compiled server binary be the process of a round (`sidecar-entry.ts`). */
export const DISK_ROUND_FLAG = "--disk-round";

/** Our own executable: with the script in a checkout, with the flag in a single-file binary. */
export function diskRoundCommand(deps: { moduleDir?: string; execPath?: string; exists?: (path: string) => boolean } = {}): string[] {
  const script = resolve(deps.moduleDir ?? import.meta.dir, "disk-round-main.ts");
  return [deps.execPath ?? process.execPath, (deps.exists ?? existsSync)(script) ? script : DISK_ROUND_FLAG];
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let held = "";
  for await (const chunk of stream) {
    const parts = (held + decoder.decode(chunk, { stream: true })).split("\n");
    held = parts.pop()!;
    yield* parts;
  }
}

/**
 * How long the process of a round may say nothing while it owes an answer. It is not a
 * limit on the round, which waits between slices for as long as the computer is hot.
 */
const SILENCE_MS = 10 * 60_000;

/** Runs one round in a child process, a line of JSON each way. */
export function runInChild(command: string[] = diskRoundCommand(), silenceMs = SILENCE_MS): RunRound {
  return async (plan, on) => {
    const child = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    let silent = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expectAnswer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { silent = true; child.kill("SIGKILL"); }, silenceMs);
    };
    const say = (line: string) => { child.stdin.write(`${line}\n`); child.stdin.flush(); expectAnswer(); };
    try {
      say(JSON.stringify(plan));
      for await (const line of lines(child.stdout)) {
        expectAnswer();
        const message = JSON.parse(line) as { root?: number; node?: ScannedNode | null; tick?: true; done?: true };
        if (message.root !== undefined) on.root(message.root, message.node ?? null);
        else if (message.done) return true;
        else if (message.tick) {
          clearTimeout(timer);
          if (!(await on.between())) return false;
          say("go");
        }
      }
      const code = await child.exited;
      throw new Error(silent ? `the process of the round said nothing for ${silenceMs} ms` : `the process of the round ended early (${code})`);
    } finally {
      clearTimeout(timer);
      child.kill();
      await child.exited;
    }
  };
}

export function diskRoundRunner(): RunRound | null {
  return loadNativeModule()?.DiskRound ? runInChild() : null;
}

export function diskWatch(): DiskWatch | null {
  const Watch = loadNativeModule()?.DiskWatch;
  return Watch ? new Watch() : null;
}

/** What removing a folder gives back, weighed in a round of its own that keeps nothing. */
export async function weighOnce(run: RunRound, path: string, closed: string[]): Promise<number | null> {
  let reclaim: number | null = null;
  await run(
    { roots: [{ path, exclude: [], reuse: false }], closed, depth: 0, top: 0 },
    { root: (_, node) => { reclaim = node?.reclaim ?? null; }, between: async () => true },
  );
  return reclaim;
}
