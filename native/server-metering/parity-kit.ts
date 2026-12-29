/** What the parity tests of this crate share: the seeded inputs, the folders on disk and one line of a transcript. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { projectIdForPath } from "../../shared/board";

export const HOUR = 3_600_000;
export const sec = (ms: number) => Math.floor(ms / 1000);

/** Through JSON, as the driver's answers come: `undefined` keys gone, -0 is 0. */
export const wire = <T>(v: T): T => (v === undefined ? null : JSON.parse(JSON.stringify(v))) as T;

/** A seeded generator: the same inputs on every run. */
export function seeded(seed: number) {
  const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  return { rnd, pick: <T>(list: readonly T[]) => list[Math.floor(rnd() * list.length)]!, int: (max: number) => Math.floor(rnd() * max) };
}

export const line = (o: object) => JSON.stringify(o);
export const assistant = (id: string | undefined, usage: object, extra: { model?: string; ts?: string; cwd?: string; speed?: string } = {}) =>
  line({ type: "assistant", uuid: id, timestamp: extra.ts ?? "2026-11-17T15:05:00.000Z", cwd: extra.cwd ?? "/w", message: { id, model: extra.model ?? "claude-haiku-5-5", usage: extra.speed ? { ...usage, speed: extra.speed } : usage } });

/** Folders on disk: two projects, a worktree, a home, an agent home. */
export function foldersAt(base: string) {
  const dirs = {
    alpha: join(base, "code", "alpha"), beta: join(base, "code", "beta"), tree: join(base, "trees", "alpha", "feature"),
    gone: join(base, "trees", "beta", "gone"), agent: join(base, ".topics", "agents", "j"), loose: join(base, "loose"), outside: "/nowhere/else",
  };
  for (const [k, d] of Object.entries(dirs)) if (k !== "gone" && k !== "outside") mkdirSync(d, { recursive: true });
  const ids: Record<string, string> = {};
  for (const d of Object.values(dirs)) ids[d] = projectIdForPath(d);
  return { base, dirs, ids, worktreesRoot: join(base, "trees") };
}
