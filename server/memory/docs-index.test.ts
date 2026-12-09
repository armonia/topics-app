// @covers CTX-DOCS-01
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { chunkText, DocsIndex } from "./docs-index";
import type { MemoryStore } from "./stores";

function store(path: string, files: string[]): MemoryStore {
  return {
    id: "agent:t",
    kind: "agent",
    ownerAgentId: "t",
    path,
    index: null,
    cards: files.map((file) => ({ file, name: file, description: "", type: "" })),
    receivedBy: [],
    readableBy: [],
  };
}

describe("DocsIndex", () => {
  test("ranks the relevant card first and re-reads only changed files", () => {
    const dir = mkdtempSync(join(tmpdir(), "docs-index-"));
    try {
      writeFileSync(join(dir, "a.md"), "Deploy of the relay server needs a tunnel token.");
      writeFileSync(join(dir, "b.md"), "Notes about lunch and coffee.");
      const idx = new DocsIndex();
      const st = store(dir, ["a.md", "b.md"]);
      expect(idx.refresh([st]).rebuilt).toBe(2);
      expect(idx.search("relay tunnel")[0]?.file).toBe("a.md");
      expect(idx.search("zzzz")).toEqual([]);
      expect(idx.refresh([st]).rebuilt).toBe(0);
      writeFileSync(join(dir, "b.md"), "Now about relay too, a longer note.");
      utimesSync(join(dir, "b.md"), new Date(), new Date(Date.now() + 5000));
      expect(idx.refresh([st]).rebuilt).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("chunkText cuts oversized paragraphs", () => {
    expect(chunkText("x".repeat(2000)).length).toBe(3);
  });
});

describe("DocsIndex corpus", () => {
  test("indexes the store MEMORY.md and extra paths, reset forces a rebuild", () => {
    const dir = mkdtempSync(join(tmpdir(), "docs-index-"));
    try {
      writeFileSync(join(dir, "MEMORY.md"), "headline about zebra crossing");
      writeFileSync(join(dir, "x.md"), "extra file about walrus");
      const st = { ...store(dir, []), index: { path: join(dir, "MEMORY.md"), lines: 1, chars: 1, overLimit: false } };
      const idx = new DocsIndex();
      idx.refresh([st], [join(dir, "x.md")]);
      expect(idx.search("zebra")[0]?.file).toBe("MEMORY.md");
      expect(idx.search("walrus")[0]?.storeId).toBe("extra");
      idx.reset();
      expect(idx.refresh([st], [join(dir, "x.md")]).rebuilt).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
