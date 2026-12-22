/**
 * @covers MSEL-13
 *
 * The window `/v1/models` declares reaches the picker, and the aliases read
 * the newest live id with `CLAUDE_NEWEST` as the floor.
 */
import { describe, expect, test } from "bun:test";
import { declaredWindows, modelsFromBody, nativeCatalog, newestClaudeId, servedModelId, type LiveModel } from "./model-catalog";
import { contextWindowFor } from "../../../shared/context-window";
import { CLAUDE_NEWEST } from "../../../shared/claude-model-id";
import { isTopicsModelServed } from "../../../shared/task-coding-models";

/** Rows shaped as the endpoint answered on 22/12/2026 (fields trimmed to what is read). */
const BODY = {
  data: [
    { id: "claude-opus-5-6", created_at: "2026-12-21T00:00:00Z", max_input_tokens: 1_000_000, lifecycle: "active" },
    { id: "claude-sonnet-5-6", created_at: "2026-12-21T00:00:00Z", max_input_tokens: 1_000_000, lifecycle: "active" },
    { id: "claude-opus-4-5-20251101", created_at: "2025-11-01T00:00:00Z", max_input_tokens: 200_000, lifecycle: "active" },
    { id: "claude-haiku-4-5-20251001", created_at: "2025-10-01T00:00:00Z", max_input_tokens: 200_000, lifecycle: "active" },
    { id: "claude-opus-4-1", created_at: "2025-08-01T00:00:00Z", max_input_tokens: 200_000, lifecycle: "deprecated" },
  ],
};

describe("declared windows", () => {
  const rows = modelsFromBody(BODY)!;

  test("the body keeps the window and the date, and drops deprecated rows", () => {
    expect(rows.map((r) => r.id)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-4-5-20251101", "claude-haiku-4-5-20251001"]);
    expect(rows[0]).toEqual({ id: "claude-opus-5-6", createdAt: "2026-12-21T00:00:00Z", maxInputTokens: 1_000_000 });
  });

  test("a bare claude-opus-5-6 is declared at 1M, and declared beats the table", () => {
    const windows = declaredWindows(["claude-opus-5-6", "claude-opus-5-6[1m]", "claude-haiku-4-5"], rows);
    expect(windows["claude-opus-5-6"]).toBe(1_000_000);
    expect(contextWindowFor("claude-opus-5-6", windows["claude-opus-5-6"]).tokens).toBe(1_000_000);
    // The `[1m]` id stays with the table (its marker is the long window).
    expect(windows["claude-opus-5-6[1m]"]).toBeUndefined();
    // An undated picker id reads the dated row of the same version.
    expect(windows["claude-haiku-4-5"]).toBe(200_000);
  });

  test("offline: no rows, no declared windows, the table answers", () => {
    expect(declaredWindows(nativeCatalog([]), [])).toEqual({});
    expect(contextWindowFor("claude-opus-5-6").tokens).toBe(1_000_000);
  });
});

describe("aliases", () => {
  test("the floor is CLAUDE_NEWEST when the live list is unknown", () => {
    expect(newestClaudeId("opus", nativeCatalog([]))).toBe(CLAUDE_NEWEST.opus);
    expect(newestClaudeId("sonnet")).toBe(CLAUDE_NEWEST.sonnet);
  });

  test("an older live list never goes below the floor", () => {
    expect(newestClaudeId("opus", nativeCatalog(["claude-opus-5-5"]))).toBe(CLAUDE_NEWEST.opus);
  });

  test("a chat request with model `opus` or `sonnet` is served by the topics engine", () => {
    const catalog = nativeCatalog([]);
    expect(isTopicsModelServed("opus", catalog)).toBe(true);
    expect(isTopicsModelServed("sonnet[1m]", catalog)).toBe(true);
    expect(isTopicsModelServed("claude-opus-9-9", catalog)).toBe(false);
    expect(servedModelId("opus", catalog, [])).toBe(CLAUDE_NEWEST.opus);
    expect(servedModelId("sonnet[1m]", catalog, [])).toBe(`${CLAUDE_NEWEST.sonnet}[1m]`);
    expect(contextWindowFor("opus").tokens).toBe(1_000_000);
  });
});

describe("next release, zero code edits: claude-opus-5-7 appears in the live list", () => {
  const live: LiveModel[] = [{ id: "claude-opus-5-7", createdAt: "2027-01-10T00:00:00Z", maxInputTokens: 1_000_000 }, ...modelsFromBody(BODY)!];
  const ids = live.map((r) => r.id);
  const catalog = nativeCatalog(ids);

  test("picker, alias and window follow it", () => {
    expect(catalog.slice(0, 2)).toEqual(["claude-opus-5-7[1m]", "claude-opus-5-7"]);
    expect(newestClaudeId("opus", catalog)).toBe("claude-opus-5-7");
    expect(servedModelId("opus", catalog, ids)).toBe("claude-opus-5-7");
    expect(declaredWindows(catalog, live)["claude-opus-5-7"]).toBe(1_000_000);
    // Without the declared row the table reads the newest Opus row, not Opus 5.0.
    expect(contextWindowFor("claude-opus-5-7").tokens).toBe(1_000_000);
  });
});
