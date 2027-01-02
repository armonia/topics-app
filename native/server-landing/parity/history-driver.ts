/**
 * Talks to `src/bin/driver_history.rs`. What the Rust modules ask of other cards is
 * answered by the test, or else by what Bun's functions answered when the cases were recorded.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_LANDING_HISTORY_DRIVER ?? join(
  process.env.CARGO_TARGET_DIR ?? join(import.meta.dir, "../target"),
  "release", process.platform === "win32" ? "driver_history.exe" : "driver_history");

export type Answers = Record<string, (...args: any[]) => unknown>;

/** `ref` of the test: the recorded answer for a label. */
export type Recorded = <T>(label: string) => T;

/** `root` is this run's scratch folder: the labels name it, not its path. */
export function startDriver(ref: Recorded, root: string) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-landing/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: process.env, stdio: ["pipe", "pipe", "inherit"] });
  const lines: string[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  createInterface({ input: child.stdout! })
    .on("line", (line) => { lines.push(line); wake?.(); })
    .on("close", () => { closed = true; wake?.(); });
  const next = async (): Promise<string> => {
    while (lines.length === 0) {
      if (closed) throw new Error("the driver died: its stderr is above");
      await new Promise<void>((done) => { wake = done; });
    }
    return lines.shift()!;
  };
  const send = (message: unknown) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  return {
    async ask<T = any>(fn: string, args: object, own: Answers = {}): Promise<T> {
      send({ fn, args });
      for (;;) {
        const message = JSON.parse(await next()) as { result?: T; call?: string; args?: unknown[] };
        if (!message.call) return message.result as T;
        const call = message.call, asked = message.args!;
        const reply = async (answer: () => unknown) => {
          try { return { value: (await answer()) ?? null }; }
          catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
        };
        const mine = own[call];
        if (mine) { send(await reply(() => mine(...asked))); continue; }
        const said = ref<{ value?: unknown; error?: string }>(`${call} ${JSON.stringify(asked).replaceAll(root, "{{root}}")}`);
        // Bun's answer to this one came with a push: the origin must have the branch.
        if (call === "ensureOnOrigin" && (said.value as { ok?: boolean } | undefined)?.ok) {
          const [repo, branch] = asked as [string, string];
          Bun.spawnSync(["git", "-C", repo, "push", "-q", "origin", `refs/heads/${branch}:refs/heads/${branch}`], { env: { ...process.env } });
        }
        send(said);
      }
    },
    stop: () => void child.stdin!.end(),
  };
}
