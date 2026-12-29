/** @covers TURN-CEILING-05 */
import { expect, test } from "bun:test";
import { heaviestApp } from "./heat-jobs";

const row = (command: string, cpuPct: number) => ({ pid: 1, ppid: 0, command, cpuPct });

test("the app that weighs most is counted with all its processes and called by its short name", () => {
  const chrome = "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/x";
  expect(heaviestApp([row(chrome, 40), row(chrome, 45), row("/Applications/Xcode.app/Contents/MacOS/Xcode", 60), row("/usr/bin/node a.js", 300)])).toBe("Chrome");
  expect(heaviestApp([row(chrome, 20), row("/usr/bin/node a.js", 300)])).toBeNull();
});
