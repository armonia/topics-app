/**
 * `GET /api/context/analyze` GIVES THE LAYERS, AND GIVES THEM FRESH.
 *
 * Asked through the router the server mounts, on a real database: the layer of
 * each source, the totals, and the two edits a cached answer used to hide for
 * 15 seconds (a source switched off, the prompt rewritten).
 *
 * @covers CTX-LAYERS-01, CTX-LAYERS-02
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { CONTEXT_LAYERS, CONTEXT_PREVIEW_CHARS, type ContextLayer } from "../../shared/context-layers";
import type { Topic } from "../types";
import { createContextRouter } from "./context";

const ROOT = testTmpDir("context-analyze-layers");
const PROJECT = join(ROOT, "demo-project");
beforeAll(() => {
  setupTestDataDir(`${ROOT}/data`);
  mkdirSync(PROJECT, { recursive: true });
  writeFileSync(join(PROJECT, "CLAUDE.md"), "Always run the tests. ".repeat(20));
  writeFileSync(join(ROOT, "notes.txt"), "Attached notes. ".repeat(10));
});
afterAll(() => cleanupTestDataDir(ROOT));

interface Analysis {
  sources: { id: string; layer: ContextLayer; tokens: number; enabled: boolean; preview?: string }[];
  layers: Record<ContextLayer, number>;
  totalTokens: number;
}

const PROMPT = "You review pull requests. ".repeat(40);

async function chat(id: string) {
  const ctx = await createTestAppContext();
  const now = new Date().toISOString();
  const topic = {
    id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`,
    color: "#5865f2", icon: "MessageSquare", createdAt: now, updatedAt: now, archived: false,
    systemPrompt: PROMPT, projectPath: PROJECT, contextFiles: [join(ROOT, "notes.txt")],
  } as Topic;
  ctx.saveSingleTopic(topic);
  const router = createContextRouter(ctx);
  const analyze = async (): Promise<Analysis> => {
    const url = new URL(`http://topics.test/api/context/analyze?topicId=${id}`);
    const res = await router(new Request(url), url, url.pathname, "GET");
    expect(res?.status).toBe(200);
    return await res!.json() as Analysis;
  };
  return { analyze, save: (patch: Partial<Topic>) => ctx.saveSingleTopic({ ...topic, ...patch }) };
}

describe("GET /api/context/analyze: the harness layers", () => {
  test("every source names its layer and the six totals add up to the whole", async () => {
    const { analyze } = await chat("layers-sum");
    const a = await analyze();
    expect(Object.keys(a.layers)).toEqual([...CONTEXT_LAYERS]);
    const layerOf = (id: string) => a.sources.find((s) => s.id === id)?.layer;
    expect(layerOf("prompt:system")).toBe("agent");
    expect(layerOf("template:CLAUDE.md")).toBe("rules");
    expect(layerOf("project:awareness")).toBe("base");
    expect(layerOf(`file:${join(ROOT, "notes.txt")}`)).toBe("turn");
    expect(a.layers.agent).toBe(Math.round(PROMPT.length / 4));
    expect(a.layers.turn).toBeGreaterThan(0);
    expect(Object.values(a.layers).reduce((x, y) => x + y, 0)).toBe(a.totalTokens);
  });

  test("a source switched off is out of the very next answer", async () => {
    const { analyze, save } = await chat("layers-toggle");
    expect((await analyze()).layers.agent).toBeGreaterThan(0);
    save({ disabledContextSources: ["prompt:system"] });
    const after = await analyze();
    expect(after.layers.agent).toBe(0);
    expect(after.sources.find((s) => s.id === "prompt:system")?.enabled).toBe(false);
  });

  test("a rewritten prompt weighs its new length at once, and the preview is only its start", async () => {
    const { analyze, save } = await chat("layers-prompt");
    expect((await analyze()).sources.find((s) => s.id === "prompt:system")?.preview).toHaveLength(CONTEXT_PREVIEW_CHARS);
    save({ systemPrompt: "Short." });
    expect((await analyze()).layers.agent).toBe(2);
  });
});
