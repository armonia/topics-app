/**
 * The safe-area gate seen red: a direct env() read outside index.css is flagged.
 * @covers GATE-01
 */
import { describe, expect, test } from "bun:test";
import { SOURCE_FILE, scanText } from "./check-safe-area-source";

describe("check-safe-area-source", () => {
  test("flags a direct env() read outside the source file", () => {
    const hits = scanText("client/src/App.tsx", "a\npaddingTop: 'env(safe-area-inset-top, 0px)',");
    expect(hits).toEqual([{ file: "client/src/App.tsx", line: 2, text: "paddingTop: 'env(safe-area-inset-top, 0px)'," }]);
  });
  test("allows the variables and the defining file", () => {
    expect(scanText("client/src/App.tsx", "pt-[var(--sat)]")).toEqual([]);
    expect(scanText(SOURCE_FILE, "  --sat: env(safe-area-inset-top, 0px);")).toEqual([]);
    expect(scanText(SOURCE_FILE, "@supports (padding: env(safe-area-inset-top)) {")).toEqual([]);
  });
  test("flags a new rule inside the defining file: only the definitions are exempt", () => {
    const hits = scanText(SOURCE_FILE, "  --sat: env(safe-area-inset-top, 0px);\n.m{top:env(safe-area-inset-top)}");
    expect(hits).toEqual([{ file: SOURCE_FILE, line: 2, text: ".m{top:env(safe-area-inset-top)}" }]);
  });
  test("flags client/index.html and css served from outside src", () => {
    expect(scanText("client/index.html", '<body style="padding-top: env(safe-area-inset-top)">')).toHaveLength(1);
    expect(scanText("client/public/app.css", "body{padding:env(safe-area-inset-bottom)}")).toHaveLength(1);
  });
});
