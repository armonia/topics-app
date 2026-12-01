/**
 * @covers TAILMEM-01
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTailWindow } from "./jsonl-tail-window";

async function withFile<T>(content: string, fn: (fh: Awaited<ReturnType<typeof open>>, size: number) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "tail-window-"));
  const p = join(dir, "t.jsonl");
  writeFileSync(p, content);
  const fh = await open(p, "r");
  try { return await fn(fh, Buffer.byteLength(content)); } finally { await fh.close(); rmSync(dir, { recursive: true }); }
}

describe("readTailWindow", () => {
  test("a backlog far over the window is drained one bounded window per pass, losing no line", async () => {
    const all = Array.from({ length: 2000 }, (_, i) => `{"n":${i}}`);
    await withFile(all.join("\n") + "\n", async (fh, size) => {
      const seen: string[] = [];
      let from = 0;
      let maxHeld = 0;
      let passes = 0;
      while (from < size) {
        const w = await readTailWindow(fh, from, size, { windowBytes: 1024 });
        if (w.consumedBytes === 0) break;
        seen.push(...w.lines);
        from += w.consumedBytes;
        maxHeld = Math.max(maxHeld, w.heldBytes);
        passes += 1;
      }
      expect(seen).toEqual(all);
      expect(passes).toBeGreaterThan(5);
      // what the old one-shot read would have held: the whole backlog
      expect(maxHeld).toBeLessThanOrEqual(1024);
      expect(maxHeld).toBeLessThan(size / 5);
    });
  });

  test("a multi-byte character cut at the window edge is not counted as consumed", async () => {
    const lines = ["€€€€€€€€", "é".repeat(30), "ok"];
    await withFile(lines.join("\n") + "\n", async (fh, size) => {
      const got: string[] = [];
      let from = 0;
      while (from < size) {
        const w = await readTailWindow(fh, from, size, { windowBytes: 19 });
        if (w.consumedBytes === 0) break;
        got.push(...w.lines);
        from += w.consumedBytes;
      }
      expect(got).toEqual(lines);
    });
  });

  test("a partial last line waits: nothing consumed", async () => {
    await withFile('{"a":1}\n{"b"', async (fh, size) => {
      const w = await readTailWindow(fh, 0, size);
      expect(w.lines).toEqual(['{"a":1}']);
      expect(w.consumedBytes).toBe(8);
      const rest = await readTailWindow(fh, 8, size);
      expect(rest).toEqual({ lines: [], consumedBytes: 0, heldBytes: 4 });
    });
  });

  test("one line wider than the window widens it; past the hard cap it is skipped and said", async () => {
    const wide = "x".repeat(5000);
    await withFile(wide + "\nnext\n", async (fh, size) => {
      const w = await readTailWindow(fh, 0, size, { windowBytes: 1024 });
      expect(w.lines[0]).toBe(wide);
      let skipped = 0;
      const s = await readTailWindow(fh, 0, size, { windowBytes: 1024, hardCapBytes: 2048, onSkip: (b) => { skipped = b; } });
      expect(s.lines).toEqual([]);
      expect(s.consumedBytes).toBe(2048);
      expect(skipped).toBe(2048);
    });
  });

  test("a file shorter than the size passed (truncated after the stat) returns instead of looping", async () => {
    for (const content of ["no newline here", "ab\ncd"]) {
      await withFile(content, async (fh, real) => {
        let reads = 0;
        const capped = new Proxy(fh, {
          get(target, prop) {
            if (prop === "read") return (...a: unknown[]) => { if (++reads > 20) throw new Error("readTailWindow is looping"); return (target.read as (...x: unknown[]) => unknown)(...a); };
            const v = Reflect.get(target, prop) as unknown;
            return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(target) : v;
          },
        });
        const w = await readTailWindow(capped, 0, real + 1000, { windowBytes: 4 });
        expect(w.consumedBytes).toBeLessThanOrEqual(content.lastIndexOf("\n") + 1);
        expect(reads).toBeLessThanOrEqual(20);
      });
    }
  });
});
