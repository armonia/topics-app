/**
 * THE BOOT SWEEPS FINISHED CHATS THROUGH THE ONE `archiveTopic`, WITH ITS OWN REASON.
 *
 * Textual and narrow: the sweep's rules are driven with real rows in
 * `finished-session-archive.test.ts`; what they cannot see is the boot passing
 * the settings resolver and the retirement consequences on. Break either and
 * the suites stay green while chats that said "done" never get archived, or are
 * archived as if a person did it.
 *
 * @covers TOPIC-DONE-01
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "..");
const code = readFileSync(join(ROOT, "server/boot/routers-first.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:])\/\/.*$/gm, "$1");

test("routers-first runs sweepFinishedSessions with the settings phrases and retirementConsequences.archiveTopic", () => {
  const at = code.indexOf("sweepFinishedSessions({");
  expect(at).toBeGreaterThan(-1);
  const call = code.slice(at, at + 400);
  expect(call).toMatch(/verdicts:\s*\(\)\s*=>\s*closeStates\.verdicts\(\)/);
  expect(call).toMatch(/phrases:\s*\(\)\s*=>\s*resolveFinishedSessionPhrases\(\)/);
  expect(call).toMatch(/retirementConsequences\.archiveTopic\(id,\s*"finished-session"\)/);
});

test("the sweep's isLive asks every source of live work", () => {
  const at = code.indexOf("isLive: (sk) => unsaved.has(sk) || sessionIsLive({");
  expect(at).toBeGreaterThan(-1);
  const call = code.slice(at, at + 700);
  expect(call).toMatch(/turnRunning:\s*\(k\)\s*=>\s*activeStreams\.has\(k\)/);
  expect(call).toMatch(/cliBackground:\s*\(k\)\s*=>\s*sessionBackgroundState\(k\)\s*!==\s*"none"/);
  expect(call).toMatch(/childAgent:\s*\(k\)\s*=>\s*subagentWakeState\(k\)\s*!==\s*"none"/);
  expect(call).toMatch(/commandRunning:\s*\(k\)\s*=>\s*\[\.\.\.runningScripts\.values\(\)\]\.some\(\(sp\)\s*=>\s*sp\.status === "running" && sp\.cmd\?\.sessionKey === k\)/);
  expect(call).toMatch(/openTodos:\s*\(k\)\s*=>\s*hasOpenTodos\(ctx\.db, k\)/);
});

test("the sweep keeps a chat whose checkout holds unsaved work", () => {
  expect(code).toMatch(/const unsaved = await sessionsWithUnsavedWork\(ctx\.db, closeStates\.verdicts\(\),/);
  expect(code).toMatch(/isLive:\s*\(sk\)\s*=>\s*unsaved\.has\(sk\)\s*\|\|\s*sessionIsLive\(\{/);
});

test("the sweep archives only a chat whose requests were checked and left nothing missing", () => {
  expect(code).toMatch(/const held = await requestAudit\(\[\.\.\.asked\]\);/);
  expect(code).toMatch(/\}, sk\) \|\| !asked\.has\(sk\) \|\| held\.has\(sk\),/);
});

test("the finished-session archive stops only the preview, every other archive keeps the full stop", () => {
  expect(code).toMatch(/stopProcesses:\s*reason === "finished-session" \? stopTopicPreview : stopTopicProcessesAndPreview/);
  const preview = readFileSync(join(ROOT, "server/boot/chat-preview.ts"), "utf8");
  const body = preview.slice(preview.indexOf("export function stopTopicPreview("));
  expect(body.slice(0, body.indexOf("\n}"))).not.toMatch(/stopTopicCommandProcesses|stopTopicProcessesAndPreview|kill|process\./);
});
