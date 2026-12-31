/**
 * A TURN CLOSED BY FORCE DOES NOT COST THE CHAT ITS HISTORY.
 *
 * Chat 3d82e9af, 28/12: a turn blocked by a server fault was closed by force,
 * and the next one reached the model with the memory index and the new text,
 * none of the earlier messages. The session of that turn was fresh, so its
 * history travelled as a recap inside the first message, and the CLI was
 * interrupted before it recorded that message. Real broker, real (fake) CLI:
 * `tests/e2e/helpers/fake-claude-interrupted-before-record.ts`.
 * @covers CCLI-06
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { homedir, tmpdir } from "os";
import { slackMs } from "../../tests/helpers/time-slack";
import { claudeTranscriptCandidates } from "../../scripts/lib/usage/claude-transcript-path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
let tempDir = "";
let sock = "";
const savedEnv: Record<string, string | undefined> = {};
function setEnv(k: string, v: string) { savedEnv[k] = process.env[k]; process.env[k] = v; }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NOW = new Date().toISOString();

beforeAll(async () => {
  const { __resetAiBridgeClientForTests } = await import("../../scripts/lib/bridge/ai-bridge-client");
  __resetAiBridgeClientForTests();
  tempDir = mkdtempSync(join(tmpdir(), "forced-close-history-"));
  mkdirSync(join(tempDir, "data"), { recursive: true });
  setEnv("DATA_DIR", join(tempDir, "data"));
  setEnv("TOPICS_DATA_DIR", join(tempDir, "data"));
  setEnv("HOME", tempDir);
  setEnv("TOPICS_AI_BRIDGE", "1");
  sock = join(tempDir, "ai-bridge.sock");
  setEnv("TOPICS_AI_BRIDGE_SOCKET", sock);
  const fake = join(tempDir, "fake-claude.ts");
  cpSync(join(REPO_ROOT, "tests", "e2e", "helpers", "fake-claude-interrupted-before-record.ts"), fake);
  chmodSync(fake, 0o755);
  setEnv("TOPICS_CLAUDE_CLI_PATH", fake);
  // `homedir()` is fixed at process start in Bun: the server looks there, whatever HOME says now.
  writeFileSync(join(tempDir, "transcript-home"), homedir());

  const { initDatabase } = await import("../../scripts/lib/db/db");
  initDatabase(REPO_ROOT);
});

afterAll(async () => {
  const { __resetAiBridgeClientForTests } = await import("../../scripts/lib/bridge/ai-bridge-client");
  __resetAiBridgeClientForTests();
  try {
    const { closeDatabase } = await import("../../scripts/lib/db/db");
    closeDatabase();
  } catch { /* never opened */ }
  try {
    const pidPath = sock.replace(/\.sock$/, ".pid");
    if (existsSync(pidPath)) process.kill(Number(readFileSync(pidPath, "utf8").trim()), "SIGTERM");
  } catch { /* already gone */ }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  if (tempDir && existsSync(tempDir)) {
    for (const file of claudeTranscriptCandidates(tempDir, "any")) rmSync(dirname(file), { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  }
});

/** A chat with a mandate and a verdict already in it, and no CLI session yet. */
async function chatWithHistory(id: string) {
  const { getDatabase } = await import("../../scripts/lib/db/db");
  const db = getDatabase();
  const sk = `topic:${id}`;
  db.prepare("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, id, id, sk, NOW, NOW);
  let count = 0;
  const say = (role: "user" | "assistant", content: string) => {
    db.prepare("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, parent_id, branch_index, partial) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)")
      .run(`${id}-${count}`, sk, role, content, NOW, count, count ? `${id}-${count - 1}` : null);
    count++;
  };
  say("user", "MANDATE: review the card");
  say("assistant", "VERDICT: approved");
  return { sk, say };
}

function recorder(log: string[]) {
  const push = (ev: string) => log.push(ev);
  return {
    onTextDelta: () => push("delta"),
    onToolStart: () => push("tool"),
    onToolResult: () => push("tool-result"),
    onSubAgentUpdate: () => push("subagent"),
    onUserInputRequired: () => push("input"),
    onAborted: () => push("aborted"),
    onCompaction: () => push("compaction"),
    onDone: (m?: { result?: string }) => push(`done:${m?.result ?? ""}`),
    onError: (e: string) => push(`error:${e}`),
  };
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) return false;
    await sleep(10);
  }
  return true;
}

/** What the model was sent for each answered message. */
function requests(): string[][] {
  const file = join(tempDir, "requests.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : [];
}

async function blockThenForceClose(id: string, block: "BLOCK-HOOK" | "BLOCK-START") {
  const { ClaudeCodeProvider } = await import("./claude-code");
  const provider = new ClaudeCodeProvider({ type: "claude-code", defaultWorkspace: tempDir });
  const { sk, say } = await chatWithHistory(id);
  const blockedMarks = () => readdirSync(tempDir).filter((f) => f.startsWith("blocked-")).length;
  const before = blockedMarks();
  say("user", `${block} and go on`);
  const first: string[] = [];
  const stuck = provider.sendChat(sk, `${block} and go on`, recorder(first) as never);
  expect(await waitFor(() => blockedMarks() > before, slackMs(10_000))).toBe(true);
  await provider.abort(sk, undefined, "watchdog");
  await stuck;
  const send = async (text: string) => {
    say("user", text);
    const log: string[] = [];
    await provider.sendChat(sk, text, recorder(log) as never);
    say("assistant", "ok");
    return log;
  };
  return { provider, send };
}

describe("the turn after a forced close (real broker, real child)", () => {
  test("interrupted before the CLI recorded the message: the next request carries the earlier messages", async () => {
    const { provider, send } = await blockThenForceClose("forced-hook", "BLOCK-HOOK");
    try {
      expect(await send("pick up from here")).toContain("done:ok");
      const request = requests().at(-1)!.join("\n");
      expect(request).toContain("pick up from here");
      expect(request).toContain("MANDATE: review the card");
      expect(request).toContain("VERDICT: approved");

      // Once the CLI holds the recap it is not sent again.
      await send("and again");
      const later = requests().at(-1)!;
      expect(later.at(-1)).toBe("and again");
    } finally {
      provider.stop();
    }
  }, 30_000);

  test("interrupted before there is any transcript: the next message is answered, with the earlier ones", async () => {
    const { provider, send } = await blockThenForceClose("forced-start", "BLOCK-START");
    try {
      const sent = requests().length;
      expect(await send("pick up from here")).toContain("done:ok");
      expect(requests().length).toBe(sent + 1);
      expect(requests().at(-1)!.join("\n")).toContain("MANDATE: review the card");
    } finally {
      provider.stop();
    }
  }, 30_000);

  test("taken off the turn while the CLI is still being spawned: the recap is still owed", async () => {
    const { ClaudeCodeProvider } = await import("./claude-code");
    const provider = new ClaudeCodeProvider({ type: "claude-code", defaultWorkspace: tempDir });
    const { sk, say } = await chatWithHistory("forced-spawning");
    // A spawn that hangs until released, as with a server that does not answer.
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    const spawnChild = (provider as any).spawnPersistentProcess.bind(provider);
    let spawned = false;
    (provider as any).spawnPersistentProcess = (key: string) => {
      const pp = spawnChild(key);
      pp.ready = Promise.all([pp.ready, held]);
      spawned = true;
      return pp;
    };
    try {
      say("user", "go on");
      const first = provider.sendChat(sk, "go on", recorder([]) as never);
      expect(await waitFor(() => spawned, slackMs(10_000))).toBe(true);
      provider.unregisterStreamHandler(sk);
      release();
      expect((await first).notSent).toBe(true);

      say("user", "pick up from here");
      await provider.sendChat(sk, "pick up from here", recorder([]) as never);
      expect(requests().at(-1)!.join("\n")).toContain("MANDATE: review the card");
    } finally {
      provider.stop();
    }
  }, 30_000);
});
