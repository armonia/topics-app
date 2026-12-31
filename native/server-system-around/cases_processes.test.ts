/**
 * Cases no Bun test hands to area `processes`: the weight of a child read from
 * the real stores. Judged under `record_processes.ts`, which asks Rust the same.
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { recordSessionContext } from "../../server/db/session-context";
import { claudeProjectDirName } from "../../scripts/lib/usage/claude-transcript-path";
import { cliChildWeight, nativeChildWeight } from "../../server/lib/child-weight";
import { recordTurnUsage, resetNativeUsage } from "../../server/providers/native-usage-registry";

// The transcripts are written under the home of this process, which Bun reads
// once at start: only a throwaway one (the parity runner gives it) is written to.
const home = homedir();
const sandboxed = home === process.env.PARITY_HOME;
afterAll(() => resetNativeUsage());

describe("the weight of a child", () => {
  test("a native child: nothing, its usage, its context, both", () => {
    const db = new Database(":memory:");
    db.exec(readFileSync(join(import.meta.dir, "../../server/db/migrations/060-session-context.sql"), "utf8"));
    const weigh = (sessionKey: string | null, model: string | null = "claude-sonnet-5") => nativeChildWeight(db, { sessionKey, model } as any);
    expect(weigh(null)).toBeNull();
    expect(weigh("none")).toBeNull();
    recordTurnUsage("used", { input: 10, output: 5, cacheRead: 100, cacheWrite: 1 } as any, "claude-sonnet-5");
    recordTurnUsage("free", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as any);
    recordSessionContext(db, { sessionKey: "both", usedTokens: 1000, windowTokens: 200_000, model: "claude-sonnet-5" });
    recordSessionContext(db, { sessionKey: "measured", usedTokens: 5, windowTokens: 10, estimated: true });
    recordTurnUsage("both", { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 } as any, "no-such-model");
    expect(weigh("used")?.billableTokens).toBe(16);
    expect(weigh("free")).toBeNull();
    expect(weigh("measured", null)?.estimated).toBe(true);
    expect(weigh("both")?.usedTokens).toBe(1000);
  });

  test.skipIf(!sandboxed)("a CLI child: its transcript, or nothing", () => {
    const line = (id: string, input: number, cacheRead: number) => JSON.stringify({
      type: "assistant", message: { id, model: "claude-sonnet-5", usage: { input_tokens: input, output_tokens: 5, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 2 } },
    }) + "\n";
    const file = (cwd: string, id: string, text: string) => {
      const dir = join(home, ".claude", "projects", claudeProjectDirName(cwd));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${id}.jsonl`), text);
    };
    file("/w", "here", line("m1", 10, 1000) + line("m2", 20, 5000));
    file("/elsewhere", "moved", line("m1", 1, 0));
    file("/w", "empty", "");
    const weigh = (claudeSessionId: string | null) => cliChildWeight({ cwd: "/w", claudeSessionId } as any);
    expect(weigh(null)).toBeNull();
    expect(weigh("absent")).toBeNull();
    expect(weigh("empty")).toBeNull();
    expect(weigh("here")?.usedTokens).toBe(5022);
    expect(weigh("moved")).not.toBeNull();
  });
});
