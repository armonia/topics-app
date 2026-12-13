/**
 * @covers EXTSESS-08
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSessionKey, readTranscript } from "./transcript-import-run";

const home = mkdtempSync(join(tmpdir(), "transcript-run-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("readTranscript", () => {
  test("reads a jcode journal under its store, first message included", () => {
    const dir = join(home, ".jcode", "sessions");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "session_a.journal.jsonl");
    writeFileSync(file, JSON.stringify({ message: { id: "m1", role: "user", content: "ci sei?", timestamp: "2026-12-11T12:03:00Z" } }) + "\n");
    const out = readTranscript("jcode", file, undefined, home);
    if ("error" in out) throw new Error(out.error);
    expect(out.sessionKey).toBe(defaultSessionKey("jcode", file));
    expect(out.sessionKey).toBe("external:jcode:session_a");
    expect(out.messages.map((m) => m.content)).toEqual(["ci sei?"]);
  });

  test("refuses a file outside the provider's store and an unknown provider", () => {
    const stray = join(home, "other.jsonl");
    writeFileSync(stray, "{}\n");
    expect(readTranscript("jcode", stray, undefined, home)).toMatchObject({ status: 400 });
    expect(readTranscript("nope", stray, undefined, home)).toMatchObject({ status: 400 });
  });
});
