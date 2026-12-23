/** @covers CARD-EVIDENCE-01 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectCardEvidence, folderOfSpec, ownerSlug, specSlugs } from "./collect-card-evidence";

describe("collectCardEvidence", () => {
  test("only changed e2e specs count, as Playwright's folder prefix", () => {
    expect(specSlugs(["tests/e2e/chat/row-counter.spec.ts", "client/x.tsx", "tests/e2e/helpers.ts", "tests/visual/a.spec.ts"])).toEqual(["chat-row-counter"]);
  });

  test("a trimmed folder still belongs to its spec by its kept head", () => {
    // A real Playwright folder (measured): trimLongString(..., 60) then "-<project>".
    const folder = "sidebar-chat-row-card-coun-af98b-the-chat-row-at-every-width-chromium";
    expect(folderOfSpec(folder, "sidebar-chat-row-card-counter")).toBe(true);
    expect(folderOfSpec(folder, "sidebar-other")).toBe(false);
    expect(folderOfSpec("chat-row-counter-shows-chromium", "chat-row-counter")).toBe(true);
    expect(folderOfSpec("chat-row-counter-x-shows-chromium", "chat-row")).toBe(true);
    expect(folderOfSpec("chat-rows-shows-chromium", "chat-row")).toBe(false);
  });

  test("an ambiguous folder goes to the spec with the longest slug", () => {
    const all = ["sidebar-chat", "sidebar-chat-row-card-counter"];
    expect(ownerSlug("sidebar-chat-row-card-counter-short-chromium", all)).toBe("sidebar-chat-row-card-counter");
    expect(ownerSlug("sidebar-chat-row-card-coun-af98b-the-chat-row-at-every-width-chromium", all)).toBe("sidebar-chat-row-card-counter");
    expect(ownerSlug("sidebar-chat-opens-chromium", all)).toBe("sidebar-chat");
  });

  test("copies the shots and the clip written via outputPath, nothing of other specs", () => {
    const res = mkdtempSync(join(tmpdir(), "cce-"));
    const mine = join(res, "artifacts", "chat-row-counter-shows-the-count-chromium");
    const other = join(res, "artifacts-4101", "board-filters-chromium");
    mkdirSync(join(mine, "after-1440"), { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(join(mine, "after-1440", "375.png"), "x");
    writeFileSync(join(mine, "video.webm"), "x");
    writeFileSync(join(mine, "trace.zip"), "x");
    writeFileSync(join(other, "video.webm"), "x");
    const out = join(res, "card-evidence");
    const copied = collectCardEvidence({ resultsDir: res, outDir: out, changed: ["tests/e2e/chat/row-counter.spec.ts"], allSpecs: ["tests/e2e/chat/row-counter.spec.ts", "tests/e2e/board/filters.spec.ts"] });
    expect(copied.map((c) => c.replaceAll("\\", "/"))).toEqual(["chat-row-counter-shows-the-count-chromium/after-1440/375.png", "chat-row-counter-shows-the-count-chromium/video.webm"]);
    expect(existsSync(join(out, copied[0]!))).toBe(true);
  });

  test("no touched spec, nothing copied", () => {
    expect(collectCardEvidence({ resultsDir: "/nope", outDir: "/nope2", changed: ["client/a.tsx"] })).toEqual([]);
  });
});
