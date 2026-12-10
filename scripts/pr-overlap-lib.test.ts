/**
 * The overlap guard between open PRs and the requirement-id collision check.
 *
 * @covers QG-PR-OVERLAP-01
 * @covers QG-REQ-IDS-01
 */
import { describe, expect, test } from "bun:test";
import { addedReqIds, findOverlaps, renderComment, reqIdCollisions } from "./pr-overlap-lib";

const spec = (cap: string) => `openspec/specs/${cap}/spec.md`;
const addReq = (id: string) => `@@ -1 +1,2 @@\n context\n+### Requirement: ${id} - titolo`;

describe("findOverlaps", () => {
  test("two PRs on the same phone files are flagged", () => {
    const a = { number: 2817, title: "barra", files: [{ filename: "client/src/MobileChromeBar.tsx" }, { filename: "bun.lock" }] };
    const b = { number: 2818, title: "inbox", files: [{ filename: "client/src/MobileChromeBar.tsx" }, { filename: "bun.lock" }, { filename: "x.ts" }] };
    const o = findOverlaps(a, [b]);
    expect(o).toHaveLength(1);
    expect(o[0].files).toEqual(["client/src/MobileChromeBar.tsx"]); // lockfile is noise
  });

  test("disjoint PRs are silent", () => {
    expect(findOverlaps({ number: 1, title: "", files: [{ filename: "a.ts" }] }, [{ number: 2, title: "", files: [{ filename: "b.ts" }] }])).toEqual([]);
  });

  test("same capability through a change delta and the main spec", () => {
    const a = { number: 1, title: "", files: [{ filename: "openspec/changes/x/specs/mobile-chrome/spec.md" }] };
    const b = { number: 2, title: "", files: [{ filename: spec("mobile-chrome") }] };
    expect(findOverlaps(a, [b])[0].capabilities).toEqual(["mobile-chrome"]);
  });

  test("same added requirement id is caught and rendered as blocking", () => {
    const a = { number: 1, title: "", files: [{ filename: spec("mobile-chrome"), patch: addReq("MOBILE-CHROME-14") }] };
    const b = { number: 2, title: "", files: [{ filename: spec("mobile-chrome"), patch: addReq("MOBILE-CHROME-14") }] };
    const o = findOverlaps(a, [b]);
    expect(o[0].reqIds).toEqual(["MOBILE-CHROME-14"]);
    expect(renderComment(o)).toContain("bloccante");
  });

  test("only added lines count as new ids", () => {
    expect(addedReqIds([{ filename: spec("x"), patch: "-### Requirement: X-1 - a\n ### Requirement: X-2 - b" }])).toEqual([]);
  });
});

describe("reqIdCollisions", () => {
  const added = (id: string) => `## ADDED Requirements\n\n### Requirement: ${id} - t\n\n## MODIFIED Requirements\n\n### Requirement: KEEP-1 - t`;
  test("two active changes adding the same id are red", () => {
    expect(reqIdCollisions([], [{ path: "a", text: added("M-14") }, { path: "b", text: added("M-14") }])).toHaveLength(1);
  });
  test("a change adding an id main already has is red", () => {
    expect(reqIdCollisions([{ path: "s", text: "### Requirement: M-14 - t" }], [{ path: "a", text: added("M-14") }])).toHaveLength(1);
  });
  test("duplicate id inside the main specs is red", () => {
    expect(reqIdCollisions([{ path: "s", text: "### Requirement: M-14 - a\n### Requirement: M-14 - b" }], [])).toHaveLength(1);
  });
  test("MODIFIED of an existing id is fine", () => {
    expect(reqIdCollisions([{ path: "s", text: "### Requirement: KEEP-1 - t" }], [{ path: "a", text: added("M-15") }])).toEqual([]);
  });
});
