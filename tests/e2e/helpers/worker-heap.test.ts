import { describe, expect, it } from 'bun:test';
import { capWorkerHeap, WORKER_HEAP_FLAGS } from './worker-heap';

/** @covers E2E-MEM-01 */
describe('capWorkerHeap', () => {
  it('adds the ceiling to the options already there, once', () => {
    const env: Record<string, string | undefined> = { NODE_OPTIONS: '--no-warnings' };
    capWorkerHeap(env);
    capWorkerHeap(env);
    expect(env.NODE_OPTIONS).toBe(`--no-warnings ${WORKER_HEAP_FLAGS}`);
  });

  it('leaves a heap size chosen by whoever started the run', () => {
    const env: Record<string, string | undefined> = { NODE_OPTIONS: '--max_old_space_size=4096' };
    capWorkerHeap(env);
    expect(env.NODE_OPTIONS).toBe('--max_old_space_size=4096');
  });
});
