/**
 * What the column and the reading of a channel take from the channel service's
 * own file (read-only).
 *
 * @covers CHANNEL-ROW-01
 * @covers CHANNEL-ROW-02
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelIsDown, feedSignature, readChannelConversation, readChannelFacts } from "./channel-feed";
import { healthOf } from "./channel-health";

let dir: string;
let path: string;
const MIN = 60_000;

function write(statements: string[]) {
  const db = new Database(path);
  for (const sql of statements) db.run(sql);
  db.close();
}
const turn = (id: number, chat: string, created: number, meta: object, extra: { status?: string; text?: string; type?: string; thread?: string } = {}) =>
  `INSERT INTO turns VALUES (${id}, 'discord', '${chat}', '${extra.thread ?? ""}', '${extra.type ?? "group"}', '${extra.text ?? `m${id}`}', '${extra.status ?? "done"}', ${created}, '${JSON.stringify(meta)}')`;
const said = (channel: string, chat: string, t: number, who: string, text: string) => `INSERT INTO chat_log VALUES ('${channel}', '${chat}', '', ${t}, '${who}', '${text}')`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "channel-feed-"));
  path = join(dir, "c.sqlite");
  write([
    "CREATE TABLE turns (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, chat_type TEXT, text TEXT, status TEXT, created INTEGER, meta TEXT)",
    "CREATE TABLE chat_log (channel TEXT, chat TEXT, thread TEXT, t INTEGER, who TEXT, text TEXT)",
    "CREATE TABLE threads (chat TEXT, thread TEXT, title TEXT, link TEXT, card TEXT)",
  ]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the facts of a channel's row", () => {
  test("what other people wrote arrives; the owner's own words and a scheduled prompt do not", () => {
    write([
      turn(1, "7", 1 * MIN, { sender_name: "Marta", owner: false }),
      turn(2, "7", 2 * MIN, { sender_name: "Io", owner: true }),
      turn(3, "7", 3 * MIN, {}, { type: "cron" }),
      turn(4, "7", 4 * MIN, { sender_name: "Leo", owner: false }, { status: "pending" }),
      turn(5, "8", 9 * MIN, { sender_name: "Leo", owner: false }),
      said("discord", "7", 6 * MIN, "Ada", "fatto"),
    ]);
    expect(readChannelFacts(path, ["7"])!.get("7")).toEqual({ service: "discord", last: 6 * MIN, state: "working", arrivals: [1 * MIN, 4 * MIN] });
  });

  test("a channel nobody wrote in, and a file that is not there", () => {
    expect(readChannelFacts(path, ["9"])!.get("9")).toBeUndefined();
    expect(readChannelFacts(join(dir, "none.sqlite"), ["7"])).toBeNull();
  });

  test("the signature moves with a message, an answer and the end of a turn, not by itself", () => {
    write([turn(1, "7", MIN, {}, { status: "pending" })]);
    const first = feedSignature(path);
    expect(feedSignature(path)).toBe(first);
    write(["UPDATE turns SET status = 'done' WHERE id = 1"]);
    const second = feedSignature(path);
    expect(second).not.toBe(first);
    write([said("discord", "7", 2 * MIN, "Ada", "fatto")]);
    expect(feedSignature(path)).not.toBe(second);
  });
});

describe("whose line is down", () => {
  test("the service it names, or every one when it names none", () => {
    expect(channelIsDown("whatsapp", { ok: false, text: "WhatsApp scollegato da 2 ore" })).toBe(true);
    expect(channelIsDown("discord", { ok: false, text: "WhatsApp scollegato da 2 ore" })).toBe(false);
    expect(channelIsDown("discord", { ok: false, text: "il servizio non risponde" })).toBe(true);
    expect(channelIsDown("discord", { ok: true, text: "ok" })).toBe(false);
    expect(channelIsDown("discord", null)).toBe(false);
  });

  // The report as `services/channels/src/health.rs` prints it, exit 1 when it has a problem.
  const report = (stdout: string, run: Partial<Parameters<typeof healthOf>[0]> = {}) => healthOf({ stdout, stderr: "", exitCode: 1, timedOut: false, spawnFailed: false, ...run });
  const down = (health: ReturnType<typeof healthOf>) => ["discord", "whatsapp"].map((service) => channelIsDown(service, health));

  test("a notice about something else leaves every line up, even one that names a service", () => {
    expect(down(report("⚠️ Canali: 1 lavori senza esito\n"))).toEqual([false, false]);
    expect(down(report("⚠️ Canali: messaggi fermi in coda su whatsapp da oltre 15 minuti; 3 messaggi Discord entrati con oltre 20 secondi di ritardo nell'ultima ora\n"))).toEqual([false, false]);
    expect(down(report("", { stderr: "channels.sqlite non si apre\n" }))).toEqual([false, false]);
  });

  test("a dropped link takes down its own service only", () => {
    const health = report("⚠️ Canali: WhatsApp scollegato; 2 messaggi non consegnati su discord nell'ultima ora\n");
    expect(down(health)).toEqual([false, true]);
    expect(health.lost).toBe("WhatsApp scollegato");
  });

  test("no answer takes every line down: not started, past the deadline, failed without a word", () => {
    for (const run of [{ spawnFailed: true, exitCode: null }, { timedOut: true, exitCode: null }, {}]) expect(down(report("", run))).toEqual([true, true]);
    expect(down(report("⚠️ Canali: 1 lavori senza esito\n", { timedOut: true, exitCode: null }))).toEqual([true, true]);
  });
});

describe("the conversation", () => {
  test("messages and answers in order, each once even when two agents heard it, with no raw id", () => {
    write([
      turn(1, "7", 1 * MIN, { sender_name: "Marta" }, { text: "prima del registro" }),
      turn(2, "7", 10 * MIN, { sender_name: "Marta", agent: "ada" }, { text: "va bene?", status: "pending" }),
      said("discord", "7", 10 * MIN, "Marta (12345)", "va bene?"),
      said("discord:scout", "7", 10 * MIN + 400, "Marta (12345)", "va bene?"),
      said("discord", "7", 11 * MIN, "Ada", "accorcio la riga"),
      said("discord:scout", "7", 11 * MIN + 300, "Ada (999) bot", "accorcio la riga"),
      said("discord", "7", 12 * MIN, "Capo (1) proprietario", "ok"),
      said("discord", "7", 13 * MIN, "Sistema", "riavvio"),
      "INSERT INTO threads VALUES ('7', '71', 'Prezzi', 'https://chat.example/g/71', NULL)",
    ]);
    const c = readChannelConversation(path, "7")!;
    expect(c.lines.map((l) => [l.who, l.by, l.text])).toEqual([
      ["Marta", "person", "prima del registro"],
      ["Marta", "person", "va bene?"],
      ["Ada", "agent", "accorcio la riga"],
      ["Capo", "person", "ok"],
      ["Sistema", "service", "riavvio"],
    ]);
    expect(c.answersFrom).toBe(10 * MIN);
    expect(c.answering).toBe("ada");
    expect(c.link).toBe("https://chat.example/g/7");
  });

  test("a message the log does not have is there all the same, once; one joined to the next is not said twice", () => {
    write([
      said("discord", "7", 10 * MIN, "Marta (12345)", "prima riga e seconda riga"),
      turn(1, "7", 10 * MIN, { sender_name: "Marta" }, { text: "prima riga", status: "unito" }),
      turn(2, "7", 12 * MIN, { sender_name: "Leo" }, { text: "si sente?", status: "failed" }),
      said("discord", "7", 13 * MIN, "Ada", "eccomi"),
    ]);
    expect(readChannelConversation(path, "7")!.lines.map((l) => [l.who, l.text])).toEqual([["Marta", "prima riga e seconda riga"], ["Leo", "si sente?"], ["Ada", "eccomi"]]);
  });

  test("a service that keeps no answers still gives what was received", () => {
    write(["DROP TABLE chat_log", "DROP TABLE threads", turn(1, "7", MIN, { sender_name: "Marta" })]);
    const c = readChannelConversation(path, "7")!;
    expect(c.lines).toHaveLength(1);
    expect(c).toMatchObject({ answersFrom: null, answering: null, link: null });
    expect(readChannelConversation(join(dir, "none.sqlite"), "7")).toBeNull();
  });
});
