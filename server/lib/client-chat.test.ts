/**
 * A client's chat is recognised by more than its folder: the always-on agent's
 * chats all share one home, so the hub's matches are read against the session
 * key and the Discord ids of the chat too.
 *
 * @covers HOLD-33
 */
import { describe, it, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isClientChat } from "./client-chat";
import { channelIdsOf, resetChannelIdsCacheForTests } from "../services/channel-place";
import { parseHubBudgets, setHubBudgetSnapshotForTests } from "../usage/hub-project-budget";

const HOME = "/home/x/.topics/agents/home-agent";
const dirs: string[] = [];

function bridge(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-chat-"));
  dirs.push(dir);
  const path = join(dir, "channels.db");
  const db = new Database(path);
  db.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, meta TEXT)");
  db.run("INSERT INTO turns (chat, thread, meta) VALUES ('900', '4242', ?)", [JSON.stringify({ chat_title: "ORL thread", guild_title: "Agency" })]);
  db.run("INSERT INTO turns (chat, thread, meta) VALUES ('900', '5151', ?)", [JSON.stringify({ chat_title: "Internal thread", guild_title: "Agency" })]);
  db.close();
  return path;
}

afterEach(() => {
  setHubBudgetSnapshotForTests(null);
  resetChannelIdsCacheForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("isClientChat", () => {
  it("a chat of the shared agent home is a client's by its thread id, and another chat there is not", () => {
    setHubBudgetSnapshotForTests(parseHubBudgets({ projects: { orl: { client: true, match: ["4242"] } } }, null));
    const path = bridge();
    const ids = (name: string) => channelIdsOf(name, path);
    expect(isClientChat({ sessionKey: "topic:a7158a69", projectPath: HOME, name: "ORL thread" }, ids)).toBe(true);
    expect(isClientChat({ sessionKey: "topic:b0b0b0b0", projectPath: HOME, name: "Internal thread" }, ids)).toBe(false);
  });

  it("the session key carrying a client's match counts", () => {
    setHubBudgetSnapshotForTests(parseHubBudgets({ projects: { orl: { client: true, match: ["orl-defense"] } } }, null));
    expect(isClientChat({ sessionKey: "discord:default:orl-defense:7", projectPath: HOME })).toBe(true);
    expect(isClientChat({ sessionKey: "discord:default:other:7", projectPath: HOME })).toBe(false);
  });
});
