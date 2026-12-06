// @covers SYSTEM-PAGE-01
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CHUNK_CHARS, DocsIndex, splitChunks } from "./docs-index";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "docs-index-"));
  dirs.push(d);
  return d;
}

describe("splitChunks", () => {
  test("cuts on paragraphs and prefixes the first line", () => {
    const para = "x".repeat(500);
    const chunks = splitChunks(`# Title\n\n${para}\n\n${para}`);
    expect(chunks.length).toBe(2);
    expect(chunks[1]!.startsWith("# Title\n")).toBe(true);
  });
  test("slices a paragraph longer than the limit", () => {
    const chunks = splitChunks("y".repeat(CHUNK_CHARS * 2));
    expect(chunks.length).toBeGreaterThan(1);
  });
});

describe("DocsIndex", () => {
  test("ranks the passage that matches best and skips archive folders", () => {
    const root = tmp();
    mkdirSync(join(root, "archive"));
    writeFileSync(join(root, "a.md"), "# Deploy notes\n\nthe deploy pipeline uses tailscale tunnels");
    writeFileSync(join(root, "b.md"), "# Cooking\n\npasta with tomato sauce and basil leaves");
    writeFileSync(join(root, "archive", "c.md"), "# Old\n\ndeploy deploy deploy tailscale");
    const idx = new DocsIndex();
    idx.refresh([{ path: root, scope: "own" }]);
    const hits = idx.search("deploy tailscale");
    expect(hits.length).toBe(1);
    expect(hits[0]!.file.endsWith("a.md")).toBe(true);
    expect(hits[0]!.scope).toBe("own");
  });

  test("reads a file body again only when it changed, and forgets deleted files", () => {
    const root = tmp();
    const f = join(root, "a.md");
    writeFileSync(f, "# One\n\nalpha beta gamma delta");
    const idx = new DocsIndex();
    idx.refresh([{ path: root, scope: "s" }]);
    idx.refresh([{ path: root, scope: "s" }]);
    expect(idx.bodyReads).toBe(1);
    writeFileSync(f, "# One\n\nalpha beta gamma delta epsilon zeta");
    idx.refresh([{ path: root, scope: "s" }]);
    expect(idx.bodyReads).toBe(2);
    expect(idx.search("zeta").length).toBe(1);
    rmSync(f);
    idx.refresh([{ path: root, scope: "s" }]);
    expect(idx.search("zeta")).toEqual([]);
  });
});
