/**
 * The project README does not reach the model: it is written for whoever
 * downloads the app, and the root listing names it for a Read.
 * @covers CTX-README-01
 * @covers CTX-STABLE-01
 * @covers CTX-FIRST-03
 *
 * CLAUDE.md and AGENTS.md are the project's instructions and arrive whole.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppContext, Topic } from "../types";
import { adaptEnvelope } from "./adapt";
import { assembleTopicContext } from "./assemble";

const ROOT = join(process.env.TMPDIR ?? "/tmp", `readme-skip-${process.pid}`);

function envelopeFor(projectDir: string) {
  const topic = { id: "t1", name: "Chat", sessionKey: "topic:t1", projectPath: projectDir } as unknown as Topic;
  const ctx = {
    BASE_DIR: ROOT,
    STATE_DIR: ROOT,
    APP_DATA_DIR: join(ROOT, "app-data"),
    getTopicBySessionKey: (sk: string) => (sk === topic.sessionKey ? topic : null),
    loadLocalMessages: () => [],
    loadTopics: () => ({ topics: { [topic.id]: topic } }),
    resolveTopicCwd: () => projectDir,
    db: new Database(":memory:"),
  } as unknown as AppContext;
  return assembleTopicContext(ctx, { sessionKey: "topic:t1", providerName: "topics", providerStrategy: "inline-system" });
}

const block = (projectDir: string, id: string) => envelopeFor(projectDir).systemBlocks.find((b) => b.id === id);

/** `n` characters of markdown, in lines, starting with `head`. */
function longText(head: string, n: number): string {
  let s = `${head}\n`;
  for (let i = 0; s.length < n; i++) s += `- line ${i} of a long project overview\n`;
  return s.slice(0, n);
}

beforeAll(() => mkdirSync(ROOT, { recursive: true }));
afterAll(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* scratch */ } });

describe("the README in the context block", () => {
  it("a project README never becomes a context block, and its text is not sent", () => {
    const dir = join(ROOT, "big");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), longText("# Finance HEAD-OF-README", 60_000));
    writeFileSync(join(dir, "AGENTS.md"), "# Agents\nAGENTS-RULE: never push to main.\n");

    expect(block(dir, "template:README.md")).toBeUndefined();
    const payload = adaptEnvelope(envelopeFor(dir));
    expect(`${payload.stableContext}\n${payload.userContent}`).not.toContain("HEAD-OF-README");
    expect(payload.stableContext).toContain("AGENTS-RULE");
  });

  it("CLAUDE.md is instructions: it arrives whole whatever its size", () => {
    const dir = join(ROOT, "rules");
    mkdirSync(dir, { recursive: true });
    const rules = `${longText("# Rules", 60_000)}\nLAST-RULE\n`;
    writeFileSync(join(dir, "CLAUDE.md"), rules);
    expect(block(dir, "template:CLAUDE.md")!.content).toBe(rules);
  });

  it("two turns of one session, hours apart: the awareness slot is not sent again (CTX-STABLE-01)", () => {
    const dir = join(ROOT, "graph");
    mkdirSync(join(dir, "graphify-out"), { recursive: true });
    writeFileSync(join(dir, "graphify-out", "graph.json"), "{}");
    const realNow = Date.now;
    try {
      const turn1 = adaptEnvelope(envelopeFor(dir));
      const sent = new Map((turn1.inlineSlots ?? []).map((s) => [s.slot, s.hash]));
      expect(sent.size).toBeGreaterThan(0);
      // Three hours later the graph is "3h old" to a clock-reading label; it must read the same.
      Date.now = () => realNow() + 3 * 3_600_000;
      const turn2 = adaptEnvelope(envelopeFor(dir), { alreadySent: sent });
      expect(turn2.userContent).not.toContain("Code graph available");
      expect(turn2.inlineSlots).toEqual(turn1.inlineSlots);
    } finally {
      Date.now = realNow;
    }
  });
});

describe("the memory index in the context block (CTX-FIRST-03)", () => {
  const line = (i: number) => `- **entry ${i}** → [card](card_${i}.md): what it says`;

  /** @covers CTX-FIRST-03 */
  it("over 200 lines: the first 200 arrive, the rest does not, and the note names the file", async () => {
    const { capMemoryIndex, MEMORY_INDEX_MAX_LINES } = await import("./assemble");
    const index = Array.from({ length: 450 }, (_, i) => line(i)).join("\n");
    const cut = capMemoryIndex(index, "/memory/MEMORY.md");
    expect(cut).toContain(`entry ${MEMORY_INDEX_MAX_LINES - 1}**`);
    expect(cut).not.toContain(`entry ${MEMORY_INDEX_MAX_LINES}**`);
    expect(cut).toContain("first 200 of 450 lines");
    expect(cut).toContain("/memory/MEMORY.md");
  });

  /** @covers CTX-FIRST-03 */
  it("over 25 KB before 200 lines: the byte limit cuts first, at a line end", async () => {
    const { capMemoryIndex, MEMORY_INDEX_MAX_BYTES } = await import("./assemble");
    const wide = (i: number) => `- entry ${i} ${"x".repeat(990)}`;
    const index = Array.from({ length: 100 }, (_, i) => wide(i)).join("\n");
    expect(index.length).toBeGreaterThan(MEMORY_INDEX_MAX_BYTES);
    const cut = capMemoryIndex(index, "/memory/MEMORY.md");
    const body = cut.slice(0, cut.indexOf("\n\n[Memory index cut here"));
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MEMORY_INDEX_MAX_BYTES);
    expect(body.split("\n").every((l) => l.startsWith("- entry") && l.endsWith("x"))).toBe(true);
    expect(cut).toContain("lines.");
  });

  /** @covers CTX-FIRST-03 */
  it("a short index arrives whole, byte for byte", async () => {
    const { capMemoryIndex } = await import("./assemble");
    const short = [line(1), line(2)].join("\n");
    expect(capMemoryIndex(short, "/memory/MEMORY.md")).toBe(short);
  });
});
