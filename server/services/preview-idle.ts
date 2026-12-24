/**
 * A PREVIEW NOBODY HAS OPENED FOR HALF AN HOUR GOES TO SLEEP, and wakes when
 * somebody looks: its server tree is closed and its port held by a listener of a
 * few bytes, whose first request starts the preview again on the same port.
 * Measured 24/12: each worktree preview is 5 processes and about 200 MB.
 */

export const PREVIEW_IDLE_MS = 30 * 60_000;

/** The listener that stands on a sleeping preview's port. */
export interface Standby { stop(): void }

export interface PreviewIdleDeps {
  /** True when somebody is connected to the preview; null when it cannot be told (never closed then). */
  hasVisitor?(port: number): Promise<boolean | null>;
  /** Holds `port` and calls `onRequest` at the first request. Absent: previews are never put to sleep. */
  standby?(port: number, onRequest: () => void): Standby | null;
  idleMs?: number;
  now?(): number;
}

interface IdleContext {
  deps: PreviewIdleDeps;
  live: Map<string, { port: number }>;
  log(msg: string, err?: unknown): void;
  teardown(sourceId: string): Promise<void>;
  wake(sourceId: string): Promise<void>;
}

export function createPreviewIdle(ctx: IdleContext) {
  const idleMs = ctx.deps.idleMs ?? PREVIEW_IDLE_MS;
  const now = ctx.deps.now ?? (() => Date.now());
  const seen = new Map<string, number>();
  const asleep = new Map<string, { port: number; standby: Standby }>();

  /** The port of a sleeping preview, freed for whoever starts it again (or drops it). */
  function release(sourceId: string): number | null {
    const s = asleep.get(sourceId);
    if (!s) return null;
    asleep.delete(sourceId);
    s.standby.stop();
    return s.port;
  }

  async function sleep(sourceId: string): Promise<void> {
    const p = ctx.live.get(sourceId);
    seen.delete(sourceId);
    if (!p) return;
    await ctx.teardown(sourceId);
    if (!ctx.deps.standby) return;
    const standby = ctx.deps.standby(p.port, () => { void ctx.wake(sourceId); });
    if (standby) asleep.set(sourceId, { port: p.port, standby });
  }

  async function sweep(): Promise<void> {
    if (!ctx.deps.hasVisitor || !ctx.deps.standby) return;
    for (const [sourceId, p] of [...ctx.live]) {
      let visitor: boolean | null = null;
      try { visitor = await ctx.deps.hasVisitor(p.port); } catch (err) { ctx.log(`[preview] visitor probe failed on :${p.port}`, err); }
      const last = seen.get(sourceId);
      if (visitor !== false || last === undefined) { seen.set(sourceId, now()); continue; }
      if (now() - last < idleMs) continue;
      ctx.log(`[preview] ${sourceId}: nobody has opened :${p.port} for ${Math.round(idleMs / 60_000)} min, closing it until somebody does`);
      await sleep(sourceId);
    }
    for (const id of seen.keys()) if (!ctx.live.has(id)) seen.delete(id);
  }

  return {
    sweep,
    sleep,
    release,
    ports: (): number[] => [...asleep.values()].map((s) => s.port),
    sleeping: (): string[] => [...asleep.keys()],
  };
}
