/**
 * Reading a transcript appends to what was parsed instead of re-reading the file.
 * @covers USAGE-28
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTranscript, startTranscriptPass } from "./transcript-calls";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  startTranscriptPass(); // a test that spent the budget must not starve the next one
});

const line = (id: string, model = "m", cwd?: string) => JSON.stringify({ type: "assistant", timestamp: "2026-11-20T10:00:00Z", cwd, message: { id, model, usage: { input_tokens: 1, output_tokens: 2 } } });

describe("readTranscript", () => {
  test("a grown file adds only its new calls, a repeated id counts once", () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-")); dirs.push(dir);
    const file = join(dir, "s.jsonl");
    writeFileSync(file, `${line("a")}\n${line("a")}\n${line("b")}\n`);
    expect(readTranscript(file).length).toBe(2);
    appendFileSync(file, `${line("c")}\n`);
    expect(readTranscript(file).length).toBe(3);
  });

  test("a half-written last line waits for its end", () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-")); dirs.push(dir);
    const file = join(dir, "s.jsonl");
    const whole = line("x");
    writeFileSync(file, `${line("a")}\n${whole.slice(0, 20)}`);
    expect(readTranscript(file).length).toBe(1);
    appendFileSync(file, `${whole.slice(20)}\n`);
    expect(readTranscript(file).length).toBe(2);
  });

  test("a truncated file is read again from the start", () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-")); dirs.push(dir);
    const file = join(dir, "s.jsonl");
    writeFileSync(file, `${line("a")}\n${line("b")}\n`);
    expect(readTranscript(file).length).toBe(2);
    writeFileSync(file, `${line("z")}\n`);
    expect(readTranscript(file).length).toBe(1);
  });

  test("a multi-byte character cut between two reads does not lose its line", () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-")); dirs.push(dir);
    const file = join(dir, "s.jsonl");
    const second = Buffer.from(line("b", "m", "/città"));
    const cut = second.indexOf(0xc3) + 1; // between the two bytes of the accented letter
    writeFileSync(file, Buffer.concat([Buffer.from(`${line("a")}
`), second.subarray(0, cut)]));
    expect(readTranscript(file).length).toBe(1);
    appendFileSync(file, Buffer.concat([second.subarray(cut), Buffer.from("\n")]));
    expect(readTranscript(file).length).toBe(2);
  });

  test("the second read parses only the new bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-")); dirs.push(dir);
    const file = join(dir, "s.jsonl");
    writeFileSync(file, `${line("a", "old")}
`);
    expect(readTranscript(file)[0].model).toBe("old");
    // Same size, other model: a read from the start would show it, a read of the tail alone cannot.
    writeFileSync(file, `${line("a", "new")}
${line("b")}
`);
    const calls = readTranscript(file);
    expect(calls.map((c) => c.model)).toEqual(["old", "m"]);
  });
});

/**
 * The budget is what keeps a backlog from going through the heap in one pass:
 * measured in `scripts/bench/usage-refresh-peak-rss.ts`, an unbounded pass over
 * 5.6 GB of transcripts peaked at 1019 MB of RSS against 298 MB with the
 * budget. These tests fail if a pass goes back to reading everything it finds.
 */
describe("the bytes one pass may parse", () => {
  /** A transcript of `count` priced lines, each one its own call. */
  const corpus = (count: number): string => {
    let out = "";
    for (let i = 0; i < count; i++) out += `${line(`id-${i}`)}\n`;
    return out;
  };

  test("a pass stops at its budget and the next one carries on, until every call is in", () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-")); dirs.push(dir);
    const file = join(dir, "s.jsonl");
    const text = corpus(400);
    writeFileSync(file, text);
    // A budget worth about a tenth of the file: a pass that read the file whole
    // would answer 400 straight away.
    const budget = Math.ceil(text.length / 10);
    startTranscriptPass(budget);
    const first = readTranscript(file).length;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(400);
    let seen = first;
    for (let pass = 0; pass < 20 && seen < 400; pass++) {
      startTranscriptPass(budget);
      const now = readTranscript(file).length;
      expect(now).toBeGreaterThan(seen); // every pass makes progress
      seen = now;
    }
    expect(seen).toBe(400);
  });

  test("the budget is shared by every file of the pass, not handed out per file", () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-")); dirs.push(dir);
    const a = join(dir, "a.jsonl");
    const b = join(dir, "b.jsonl");
    const text = corpus(200);
    writeFileSync(a, text);
    writeFileSync(b, text);
    // Enough for the first file and nothing more: a per-file budget would let
    // the second one through as well.
    startTranscriptPass(text.length);
    expect(readTranscript(a).length).toBe(200);
    expect(readTranscript(b).length).toBe(0);
    startTranscriptPass(text.length);
    expect(readTranscript(b).length).toBe(200);
  });

  test("a spent budget leaves the file unread instead of reading it whole", () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-")); dirs.push(dir);
    const file = join(dir, "s.jsonl");
    writeFileSync(file, corpus(50));
    startTranscriptPass(0);
    expect(readTranscript(file).length).toBe(0);
    startTranscriptPass();
    expect(readTranscript(file).length).toBe(50);
  });

  /**
   * More calls than the parsed-cache cap holds, so some file must be
   * forgotten while others are still catching up. Before `evictOverCap`
   * spared files with pending bytes, the forgotten one restarted from offset
   * zero on its next pass and burned its share of the budget re-parsing bytes
   * already counted, and a done file's state was moved to the front of the
   * recency order on every visit even when nothing new was read, so the SAME
   * early file (always the first one a refresh asks about) kept being
   * forgotten again right after each recovery: with enough files over the
   * cap the pass never converged, the sum stayed stuck under the real total
   * forever (reported on card 59f8c4a0, with heavier lines than this test's
   * `corpus`: 12 files, budget 21 MB, sum oscillating between 148k and 171k,
   * never the true count).
   *
   * `filler` pads each line past `transcript-calls.ts`'s per-call heap
   * estimate (300 bytes) so the retained cost of the corpus below (10 files x
   * 19,000 calls = 5.7 MB over the 48 MB cap) needs several refreshes to
   * build up before the cap bites, the same way a real backlog does.
   */
  test("a backlog bigger than the cache still converges to the exact total, and stays there under a realistic budget", () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-")); dirs.push(dir);
    const filler = "x".repeat(300);
    const heavyLine = (id: string) => JSON.stringify({ type: "assistant", timestamp: "2026-11-20T10:00:00Z", filler, message: { id, model: "m", usage: { input_tokens: 1, output_tokens: 2 } } });
    const heavyCorpus = (count: number): string => {
      let out = "";
      for (let i = 0; i < count; i++) out += `${heavyLine(`id-${i}`)}\n`;
      return out;
    };
    const callsPerFile = 19_000;
    const fileCount = 10;
    const files = Array.from({ length: fileCount }, (_, i) => join(dir, `s${i}.jsonl`));
    for (const file of files) writeFileSync(file, heavyCorpus(callsPerFile));
    const budget = 15 * 1024 * 1024;
    const total = callsPerFile * fileCount;

    const sumAll = () => files.reduce((n, f) => n + readTranscript(f).length, 0);

    let sum = 0;
    for (let pass = 0; pass < 60 && sum < total; pass++) {
      startTranscriptPass(budget);
      sum = sumAll();
    }
    expect(sum).toBe(total);

    // The production budget, not the artificially tight one above: a refresh
    // never runs that tight in practice (it is sized for the heaviest corpus
    // measured, `scripts/bench/usage-refresh-peak-rss.ts`), so a few more
    // passes over an already-finished backlog must not drop it again.
    for (let pass = 0; pass < 5; pass++) {
      startTranscriptPass();
      expect(sumAll()).toBe(total);
    }
  });
});
