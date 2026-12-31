/** @covers TURN-CEILING-08 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProcesses, heaviest, type HeatRow } from "./heat-jobs";

const NOTHING = { server: 0, agents: 0 };
const row = (pid: number, ppid: number, command: string, cpuPct: number): HeatRow => ({ pid, ppid, command, cpuPct });
const HELIUM = row(700, 1, "/Applications/Helium.app/Contents/MacOS/Helium", 55);
const SERVER = row(100, 1, "bun server.ts", 60);

/** Who weighs most in a table where the server is pid 100 and pid 200 is a chat's CLI. */
function weighed(rows: HeatRow[], gone = NOTHING): string {
  const agents = agentProcesses(rows, { serverPid: 100, sessions: new Map([["topic:chat", [200]]]), roots: [] });
  const most = heaviest(rows, agents, 100, gone)!;
  return [most.kind, most.name].filter(Boolean).join(" ");
}

test("a program is counted with all its processes and called by its short name", () => {
  const chrome = "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/x";
  expect(weighed([row(1, 0, chrome, 40), row(2, 0, chrome, 45), row(3, 0, "/Applications/zoom.us.app/Contents/MacOS/zoom.us", 60)])).toBe("program Chrome");
  expect(weighed([row(1, 0, chrome, 60), row(2, 0, "/opt/homebrew/bin/litestream replicate", 90)])).toBe("program litestream");
});

test("Topics, its agents and the system are weighed like everybody else", () => {
  // The night of 30/12: the notice said Helium, while the server with its short git commands took twice that.
  expect(weighed([HELIUM, SERVER, row(101, 100, "/usr/bin/git status", 10)], { server: 48, agents: 0 })).toBe("topics");
  expect(weighed([HELIUM, SERVER, row(200, 100, "claude --resume chat", 40), row(201, 200, "node work.js", 45)])).toBe("agents");
  expect(weighed([HELIUM, SERVER, row(200, 100, "claude --resume chat", 40), row(201, 200, "cargo build", 90)])).toBe("compile");
  expect(weighed([HELIUM, SERVER, row(300, 1, "/usr/libexec/opendirectoryd", 60), row(301, 1, "/System/Library/CoreServices/WindowServer", 40)])).toBe("system");
});

// The notice said «Application»: the name was cut at the first space of the path.
test("a program whose path holds spaces is called by its executable", () => {
  const top = mkdtempSync(join(tmpdir(), "weight-"));
  const folder = join(top, "Application Support", "Some Tool");
  mkdirSync(folder, { recursive: true });
  const agent = join(folder, "sync agent");
  const script = join(folder, "cli tool.js");
  writeFileSync(agent, "");
  writeFileSync(script, "");
  expect(weighed([row(1, 0, `${agent} --watch /tmp/x`, 90)])).toBe("program sync agent");
  expect(weighed([row(1, 0, `node ${script} run`, 90)])).toBe("program cli tool");
  rmSync(top, { recursive: true, force: true });
});
