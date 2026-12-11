/**
 * A DETACHED JOB THE SESSION LEFT RUNNING OUTLIVES THE AUTOMATIC ARCHIVE (card 5bf179ea).
 *
 * The finished-chat sweep stops only the chat's preview: a release under nohup
 * started by the session is not Topics' to kill.
 *
 * @covers TOPIC-DONE-01
 */
import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { stopTopicPreview } from "./chat-preview";

const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" });
child.unref();
afterAll(() => { try { process.kill(child.pid!); } catch { /* already gone */ } });

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("stopTopicPreview tears down the chat preview and leaves a detached process alive", async () => {
  const torn: string[] = [];
  stopTopicPreview("topic-1", (id) => { torn.push(id); });
  await new Promise((r) => setTimeout(r, 300));
  expect(torn).toHaveLength(1);
  expect(torn[0]).toContain("topic-1");
  expect(alive(child.pid!)).toBe(true);
});
