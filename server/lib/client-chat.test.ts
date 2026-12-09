/**
 * A chat of the shared agent home is a client's by the bridge's stable topic
 * map (topics.json), never by title.
 *
 * @covers HOLD-33
 */
import { describe, it, expect, afterEach } from "bun:test";
import { isClientChat } from "./client-chat";
import { bridgeIdsOfTopic, parseBridgeTopicMap, resetBridgeTopicMapCacheForTests } from "../services/bridge-topic-map";
import { parseHubBudgets, setHubBudgetSnapshotForTests } from "../usage/hub-project-budget";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = "/home/x/.topics/agents/home-agent";
const CLIENT_A = "c0ffee01";
const STUDIO = "4643635c";
const INTERNAL = "36262159";

// Shape of the bridge's real topics.json: key -> topic id and session key.
const MAP = JSON.stringify({
  "discord:1577800000000000001:1577800000000000002": { id: CLIENT_A, session_key: `topic:${CLIENT_A}` },
  "discord:1577500000000000001:1577500000000000002": { id: STUDIO, session_key: `topic:${STUDIO}` },
  "discord:1577600000000000001:": { id: INTERNAL, session_key: `topic:${INTERNAL}` },
  "discord:visione:1577700000000000001:1577700000000000002": { id: "deadbeef", session_key: "topic:deadbeef" },
});

const dirs: string[] = [];
function mapFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-chat-"));
  dirs.push(dir);
  const path = join(dir, "topics.json");
  writeFileSync(path, MAP);
  return path;
}

afterEach(() => {
  setHubBudgetSnapshotForTests(null);
  resetBridgeTopicMapCacheForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("isClientChat", () => {
  it("CLIENT_A and Studio chats are clients by channel/thread ids, an internal chat is not", () => {
    setHubBudgetSnapshotForTests(parseHubBudgets({ projects: {
      client-a: { client: true, match: ["1577800000000000001", "1577800000000000002"] },
      studio: { client: true, match: ["1577500000000000002"] },
    } }, null));
    const path = mapFile();
    const ids = (ref: string) => bridgeIdsOfTopic(ref, path);
    const chat = (id: string) => ({ sessionKey: `topic:${id}`, projectPath: HOME, topicId: id });
    expect(isClientChat(chat(CLIENT_A), ids)).toBe(true);
    expect(isClientChat(chat(STUDIO), ids)).toBe(true);
    expect(isClientChat(chat(INTERNAL), ids)).toBe(false);
  });

  it("the session key carrying a client's match counts", () => {
    setHubBudgetSnapshotForTests(parseHubBudgets({ projects: { client-a: { client: true, match: ["client-a-defense"] } } }, null));
    expect(isClientChat({ sessionKey: "discord:default:client-a-defense:7", projectPath: HOME })).toBe(true);
    expect(isClientChat({ sessionKey: "discord:default:other:7", projectPath: HOME })).toBe(false);
  });
});

describe("parseBridgeTopicMap", () => {
  it("inverts the map to topic id -> channel and thread ids, scoped keys included", () => {
    const m = parseBridgeTopicMap(MAP);
    expect(m.get(CLIENT_A)).toEqual(["1577800000000000001", "1577800000000000002"]);
    expect(m.get(INTERNAL)).toEqual(["1577600000000000001"]);
    expect(m.get("deadbeef")).toEqual(["1577700000000000001", "1577700000000000002"]);
    expect(parseBridgeTopicMap("not json").size).toBe(0);
  });
});
