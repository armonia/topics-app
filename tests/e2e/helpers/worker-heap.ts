/**
 * A ceiling on the V8 heap of the Playwright workers.
 *
 * Left alone, V8 sizes its heap on the memory of the machine and lets a worker
 * grow before it collects. With these two figures the workers of a two-process
 * round went from 306 to 250 MB or less (PSS, 24 spec files) at the same time
 * per test. Workers are forked from the runner and read `NODE_OPTIONS` when they
 * start, so setting it from the config reaches them and not the runner.
 */
export const WORKER_HEAP_FLAGS = "--max-old-space-size=512 --max-semi-space-size=2";

/** Adds the ceiling to `env.NODE_OPTIONS`, unless whoever started the run chose a heap size. */
export function capWorkerHeap(env: Record<string, string | undefined>): void {
  const current = env.NODE_OPTIONS ?? "";
  if (/--max[-_](old|semi)[-_]space[-_]size/.test(current)) return;
  env.NODE_OPTIONS = `${current} ${WORKER_HEAP_FLAGS}`.trim();
}
