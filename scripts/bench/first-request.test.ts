/**
 * The first-request bench: the estimate, the artefact shape, the references.
 * @covers CTX-FIRST-02
 */
import { describe, expect, test } from "bun:test";
import { REFERENCES, SCHEMA, buildArtefact, estimateBody, estimateTokens } from "./first-request";

describe("the estimate", () => {
  test("is characters / 3.5, rounded up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a".repeat(7))).toBe(2);
    expect(estimateTokens("a".repeat(8))).toBe(3);
  });

  test("splits a body into tools, system and context, and a deferred tool costs nothing", () => {
    const loaded = { name: "Read", description: "x".repeat(70), input_schema: { type: "object" } };
    const deferred = { name: "rare", description: "y".repeat(7000), input_schema: { type: "object" }, defer_loading: true };
    const body = {
      system: [{ type: "text", text: "s".repeat(35) }],
      tools: [loaded, deferred],
      messages: [{ role: "user", content: "c".repeat(350) }],
    };
    const parts = estimateBody(body);
    expect(parts.system).toBe(10);
    expect(parts.context).toBe(100);
    expect(parts.tools).toBe(estimateTokens(JSON.stringify(loaded)));
    expect(parts.total).toBe(parts.tools + parts.system + parts.context);
  });
});

describe("the artefact", () => {
  const artefact = buildArtefact({
    measuredAt: "2026-12-21T10:00:00.000Z",
    machine: "test box",
    method: "estimated",
    project: "topics-app",
    parts: { total: 110, tools: 50, system: 10, context: 50 },
    toolsLoaded: 3,
    toolsDeferred: 4,
    blocks: [
      { id: "small", content: "a".repeat(35) },
      { id: "big", content: "b".repeat(350) },
    ],
  });

  test("carries its schema, day, machine and the method that produced it", () => {
    expect(artefact.schema).toBe(SCHEMA);
    expect(artefact.measured_at).toBe("2026-12-21T10:00:00.000Z");
    expect(artefact.machine).toBe("test box");
    expect(artefact.method).toBe("estimated");
    expect(artefact.method_note).toContain("3.5");
  });

  test("lists the blocks heaviest first", () => {
    expect(artefact.native.perBlock).toEqual([
      { id: "big", tokens: 100 },
      { id: "small", tokens: 10 },
    ]);
    expect(artefact.native.total).toBe(110);
    expect(artefact.native.tools_deferred).toBe(4);
  });

  test("keeps the recorded references, the native number before the change included", () => {
    expect(artefact.references.topics_native_before).toBe(REFERENCES.topics_native_before);
    expect(artefact.references.claude_code_empty_folder).toBe(44_800);
    expect(artefact.references.source).toContain("2026-12-21");
  });
});
