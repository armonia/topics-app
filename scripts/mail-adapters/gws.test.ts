/**
 * @covers MAIL-01
 * Runs the Gmail adapter script end to end against a stand-in `gws` binary that prints answers in the
 * shape of the real CLI (users.messages list / get, format=metadata). Read-only: the stand-in refuses any
 * method other than list and get.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "gmail-gws.ts");
const WHEN = Date.parse("2026-11-28T09:00:00.000Z");
let dir = "";
let fake = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gws-adapter-"));
  fake = join(dir, "gws");
  const get = { id: "m1", threadId: "t1", snippet: "Hello", internalDate: String(WHEN), payload: { headers: [
    { name: "From", value: "Sender <sender@example.test>" }, { name: "To", value: "me@example.test" }, { name: "Subject", value: "First" },
    { name: "Message-ID", value: "<m1@example.test>" }, { name: "Date", value: new Date(WHEN).toUTCString() } ] } };
  writeFileSync(fake, `#!/bin/sh
# argv: gmail users <resource> <method> --params <json>
case "$4" in
  list) echo '${JSON.stringify({ messages: [{ id: "m1", threadId: "t1" }], resultSizeEstimate: 1 })}' ;;
  get) echo '${JSON.stringify(get)}' ;;
  *) echo "write refused: $4" >&2; exit 9 ;;
esac
`);
  chmodSync(fake, 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function run(request: unknown) {
  const child = Bun.spawn(["bun", SCRIPT], { stdin: new Blob([JSON.stringify(request)]), stdout: "pipe", stderr: "pipe", env: { ...process.env, TOPICS_GWS_CLI: fake } });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

test("list returns the message in contract shape", async () => {
  const { out, code } = await run({ op: "list", cursor: null, sinceMs: WHEN - 1000, limit: 10 });
  expect(code).toBe(0);
  const answer = JSON.parse(out) as { messages: Array<{ id: string; from: string; subject: string }>; more: boolean };
  expect(answer.messages).toHaveLength(1);
  expect(answer.messages[0]).toMatchObject({ id: "m1", from: "sender@example.test", subject: "First" });
  expect(answer.more).toBe(false);
});

test("an unsupported op is refused", async () => {
  const { code, err } = await run({ op: "send" });
  expect(code).toBe(2);
  expect(err).toContain("unsupported op");
});
