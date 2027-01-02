/**
 * The media gate seen red, on the two places that stopped WebKit and on the
 * shapes it must let through.
 * @covers PERFMEDIA-01
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DECLARED, judge, scan, sources } from "./check-media-height";

const real = (file: string) => readFileSync(join(import.meta.dir, "../..", file), "utf8");
const jsx = (text: string) => scan("client/src/A.tsx", `const A = () => (${text});`);

describe("check-media-height", () => {
  test("the client as it is passes", () => {
    expect(judge(sources().flatMap(({ file, text }) => scan(file, text)))).toEqual([]);
  });
  test("is red when a picture of a milestone or the clip player leaves its anchor", () => {
    for (const [file, pictures] of [["client/src/components/Board/GoalSections.tsx", 2], ["client/src/components/ClipPlayer.tsx", 1]] as const) {
      const text = real(file);
      expect(judge(scan(file, text)).filter((h) => h.file === file)).toEqual([]);
      const loose = text.replaceAll("absolute inset-0 h-full", "h-full");
      expect(loose).not.toBe(text);
      expect(judge(scan(file, loose)).filter((h) => h.file === file)).toHaveLength(pictures);
    }
  });
  test("is red in a box that keeps a proportion, however the height is written", () => {
    for (const picture of ['<img className="h-full" />', '<video className="size-full" />', '<img className="h-1/2" />', '<img className="h-[80%]" />', "<img style={{ height: '100%' }} />"]) {
      expect(jsx(`<div className="aspect-video">${picture}</div>`)).toHaveLength(1);
      expect(jsx(`<div className="h-40"><div className="h-full" style={{ aspectRatio: '1' }}>${picture}</div></div>`)).toHaveLength(1);
    }
    expect(jsx('<div className="aspect-video"><img className={big ? "absolute h-full" : "h-full"} /></div>')).toHaveLength(1);
    expect(scan("client/src/A.tsx", 'const cls = `h-full ${x}`; const A = () => <div className="aspect-video"><img className={cls} /></div>;')).toHaveLength(1);
  });
  test("lets through an anchored picture, a box of plain height and a height that is not a percentage", () => {
    expect(jsx('<div className="relative aspect-video"><img className="absolute inset-0 h-full w-full" /></div>')).toEqual([]);
    expect(jsx('<span className="h-5 w-5"><img className="h-full w-full" /></span>')).toEqual([]);
    expect(jsx('<div className="aspect-video"><button className="absolute inset-0 block"><img className="h-full" /></button></div>')).toEqual([]);
    expect(jsx('<div className={`flex ${tall ? "h-52" : "h-40"}`}>{images.map(() => <figure className="h-full"><img className="h-full" /></figure>)}</div>')).toEqual([]);
    expect(jsx('<div className="aspect-video"><img className="max-h-full" /><img className="aspect-[4/3] w-full" /><img className="h-8" /></div>')).toEqual([]);
  });
  test("a declaration covers the pictures it counts, and no more or fewer", () => {
    const [file, { pictures }] = Object.entries(DECLARED)[0]!;
    const others = Object.entries(DECLARED).slice(1).flatMap(([f, d]) => Array.from({ length: d.pictures }, () => ({ file: f, line: 1, problem: "" })));
    const found = (n: number) => judge([...others, ...Array.from({ length: n }, () => ({ file, line: 1, problem: "" }))]).length;
    expect([found(pictures), found(pictures + 1), found(pictures - 1)]).toEqual([0, pictures + 1, 1]);
  });
});
