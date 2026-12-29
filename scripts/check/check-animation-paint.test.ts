/**
 * The animation gate seen red: a loop on a painted property is flagged.
 * @covers MOTION-05
 */
import { describe, expect, test } from "bun:test";
import { scan } from "./check-animation-paint";

const SHIMMER = "@keyframes shimmer {\n  0% { background-position: -200% 0; }\n  100% { background-position: 200% 0; }\n}\n";
const BREATHE = "@keyframes breathe {\n  0%, 100% { opacity: 1; }\n  50% { opacity: 0.5; transform: scale(1.1); }\n}\n";
const css = (text: string) => scan([{ file: "client/src/index.css", text }]);
const tsx = (text: string) => scan([{ file: "client/src/index.css", text: SHIMMER + BREATHE }, { file: "client/src/A.tsx", text }]);

describe("check-animation-paint", () => {
  test("flags the sweep the app used to run", () => {
    expect(css(`${SHIMMER}.time-live {\n  animation: shimmer 3s linear infinite;\n}`)).toEqual([
      { file: "client/src/index.css", line: 5, problem: "looping animation `shimmer` repaints: background-position" },
    ]);
  });
  test("accepts opacity and transform loops, and any one-shot", () => {
    expect(css(`${BREATHE}.a { animation: breathe 2s steps(6) infinite; }`)).toEqual([]);
    expect(css(`${SHIMMER}.a { animation: shimmer 2s ease-out; }`)).toEqual([]);
  });
  test("reads the longhands, a list and Tailwind theme variables", () => {
    expect(css(`${SHIMMER}.a { animation-name: shimmer; animation-iteration-count: infinite; }`)).toHaveLength(1);
    expect(css(`${SHIMMER}${BREATHE}.a { animation: breathe 1s infinite, shimmer 1s infinite; }`)).toHaveLength(1);
    expect(css(`${SHIMMER}@theme { --animate-x: shimmer 1s linear infinite; }`)).toHaveLength(1);
    expect(css(".a { animation-iteration-count: infinite; }")).toHaveLength(1);
  });
  test("flags a loop whose keyframes it cannot find", () => {
    expect(css(".a { animation: ghost 1s infinite; }")).toHaveLength(1);
  });
  test("reads the loops written in code", () => {
    expect(tsx("const s = { animation: 'shimmer 1s infinite' };")).toHaveLength(1);
    expect(tsx('<i className="animate-[shimmer_1s_linear_infinite]" />')).toHaveLength(1);
    expect(tsx('<i className="animate-[breathe_1s_infinite] animate-spin" />')).toEqual([]);
    expect(tsx("el.animate([{ width: '0' }, { width: '4px' }], { duration: 1, iterations: Infinity });")).toHaveLength(1);
    expect(tsx("el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1, iterations: Infinity });")).toEqual([]);
    expect(tsx("el.animate(frames, { iterations: Infinity });")).toHaveLength(1);
    expect(tsx("<style>{`@keyframes w { to { width: 1px; } } .w { animation: w 1s infinite; }`}</style>")).toHaveLength(1);
  });
  test("ignores a loop named only in a comment", () => {
    expect(css(`${SHIMMER}/* .a { animation: shimmer 1s infinite; } */`)).toEqual([]);
    expect(tsx("// animation: 'shimmer 1s infinite'\n")).toEqual([]);
  });
});
