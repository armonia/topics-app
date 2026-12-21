/**
 * The project README does not reach the model: it is written for whoever
 * downloads the app, and the root listing names it for a Read.
 * @covers CTX-README-01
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
    const sent = adaptEnvelope(envelopeFor(dir)).userContent;
    expect(sent).not.toContain("HEAD-OF-README");
    expect(sent).toContain("AGENTS-RULE");
  });

  it("CLAUDE.md is instructions: it arrives whole whatever its size", () => {
    const dir = join(ROOT, "rules");
    mkdirSync(dir, { recursive: true });
    const rules = `${longText("# Rules", 60_000)}\nLAST-RULE\n`;
    writeFileSync(join(dir, "CLAUDE.md"), rules);
    expect(block(dir, "template:CLAUDE.md")!.content).toBe(rules);
  });

  it("the project-awareness block is the same on two builds (CTX-STABLE-01)", async () => {
    const dir = join(ROOT, "graph");
    mkdirSync(join(dir, "graphify-out"), { recursive: true });
    writeFileSync(join(dir, "graphify-out", "graph.json"), "{}");
    const first = block(dir, "template:project-awareness")!.content;
    await new Promise((r) => setTimeout(r, 1100));
    expect(block(dir, "template:project-awareness")!.content).toBe(first);
    expect(first).not.toContain("rebuilt");
  });
});
