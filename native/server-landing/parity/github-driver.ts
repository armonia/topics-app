/** Talks to `src/bin/driver_github.rs`, and the scripted ports of the Bun side. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const DRIVER = process.env.TOPICS_LANDING_DRIVER_GITHUB ?? join(import.meta.dir, "../target/debug/driver_github");

export type Json = any;

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --manifest-path native/server-landing/Cargo.toml --bin driver_github`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<{ done: (line: string) => void; fail: (e: Error) => void }> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.done(line));
  child.on("exit", (code) => { for (const w of waiting.splice(0)) w.fail(new Error(`the driver stopped (${code})`)); });
  return {
    ask: async (input: Json): Promise<Json> => JSON.parse(await new Promise<string>((done, fail) => {
      waiting.push({ done, fail });
      child.stdin!.write(`${JSON.stringify(input)}\n`);
    })),
    stop: () => void child.stdin!.end(),
  };
}

/** Same contract as `Script` of the driver: answers in order, the last one for ever, calls written down. */
export class Script {
  calls: Json[] = [];
  private used = new Map<string, number>();
  constructor(readonly answers: Json) {}
  next(name: string): Json {
    const list = this.answers?.[name] ?? [];
    const at = this.used.get(name) ?? 0;
    this.used.set(name, at + 1);
    return list[Math.min(at, list.length - 1)] ?? null;
  }
  async got(name: string, call: Json): Promise<Json> {
    this.calls.push(call);
    return this.next(name);
  }
  /** The answer, or the exception a port of Bun throws. */
  async thrown(name: string, call: Json): Promise<Json> {
    const a = await this.got(name, call);
    if (a && a.ok === false) throw new Error(a.error);
    return a?.value;
  }
  run = async (argv: string[]): Promise<{ code: number; out: string; err: string }> => {
    const line = argv.join(" ");
    this.calls.push(line);
    return this.answers?.[line] ?? { code: 1, out: "", err: "HTTP 404" };
  };
}

/** A small seeded generator: the same cases at every run. */
export function dice(seed: number) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const below = (n: number) => Math.floor(next() * n);
  const one = <T>(list: readonly T[]): T => list[below(list.length)]!;
  return {
    below, one,
    chance: (p: number) => next() < p,
    many: <T>(max: number, make: () => T): T[] => Array.from({ length: below(max + 1) }, make),
  };
}

export const sorted = (calls: Json[]): string[] => calls.map((c) => JSON.stringify(c)).sort();
