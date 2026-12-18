/** @covers HOLD-41 */
import { describe, expect, test } from "bun:test";
import { projectLabel } from "./digest-wiring";

const store = (names: Array<{ id: string; name: string; slug: string }>) =>
  ({ projectStore: { get: (id: string) => names.find((p) => p.id === id), list: () => names } }) as never;

describe("digest project label", () => {
  const ctx = store([{ id: "75e5", name: "Topics", slug: "topics-app" }]);
  test("a legacy id with a random suffix resolves to the project name", () => {
    expect(projectLabel(ctx, "topics-app-heb33m")).toBe("Topics");
  });
  test("an unknown id never leaks into the text", () => {
    expect(projectLabel(ctx, "zzz-unknown-abc123")).toBe("");
  });
});
