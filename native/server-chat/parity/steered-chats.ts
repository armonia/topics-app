/**
 * Chats for the request check in `external.test.ts`, read the same by both servers: messages steered
 * into a running turn, each with the answer it joined, and answers sent by long commands.
 */
import type { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { cardRequestSources } from "../../../server/services/request-audit";

type Row = [role: string, content: string, into?: string | null];

/** Answered, then a plain message; a turn nobody asked for; a stopped one; a mark that names no row, or one that is gone. */
const CHATS: Array<{ chat: string; rows: Row[]; asked: string; delivered?: string }> = [
  {
    chat: "answered", asked: "#1 one\n\ntwo\n\nlate\n\n#2 three", delivered: "#1\ndid it\n\n#2\nthat too",
    rows: [["user", "one"], ["assistant", "did it"], ["user", "two", "answered-2"], ["user", "three"], ["assistant", "that too"], ["user", "late", "answered-2"]],
  },
  { chat: "wake", asked: "#1 two\n\n#2 three", delivered: "#1\nwoke up\n\nwent on", rows: [["assistant", "woke up"], ["assistant", "went on"], ["user", "two", "wake-1"], ["user", "three"]] },
  { chat: "stopped", asked: "#1 one\n\ntwo", rows: [["user", "one"], ["assistant", ""], ["user", "two", "stopped-2"]] },
  { chat: "unnamed", asked: "#1 zero\n\ntwo\n\nthree", rows: [["user", "zero", "gone"], ["assistant", "did it"], ["user", "two", null], ["user", "three", "gone"]] },
];

/** `gate` fills `prompts`; `rust` answers the same chat, and the card born from its message "two". */
export async function compareSteeredChats(db: Database, gate: (keys: string[]) => Promise<Set<string>>, prompts: string[], rust: (chat: string) => Promise<unknown>) {
  for (const { chat, rows, asked, delivered } of CHATS) {
    rows.forEach(([role, content, into], i) => db.run("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)",
      [`${chat}-${i + 1}`, chat, role, content, into === undefined ? null : JSON.stringify([{ kind: "steered", ...(into ? { into } : {}) }]), 1_000 + i]));
    db.run("INSERT INTO tasks (id, text, status, created_source) VALUES (?, 'born steered', 'review', ?)", [`card-${chat}`, `message:${chat}-${rows.findIndex((r) => r[1] === "two") + 1}`]);
    prompts.length = 0;
    const held = [(await gate([chat])).has(chat)];
    const card = cardRequestSources(db, `card-${chat}`);
    expect([chat, prompts.length, card?.delivered]).toEqual([chat, 1, delivered]);
    expect(prompts[0]).toContain(`<<<MESSAGE-n1\n${asked}\nMESSAGE-n1>>>`);
    expect(await rust(chat)).toMatchObject({ card, held, prompts });
  }
}

/** One command of 5,000 characters stays whole; ten of 9,000 share the room, each with its cut. */
export async function compareLongCommands(db: Database, gate: (keys: string[]) => Promise<Set<string>>, prompts: string[], rust: (chat: string) => Promise<unknown>) {
  for (const [chat, count, size, cuts] of [["sent-one", 1, 5_000, 0], ["sent-ten", 10, 9_000, 10]] as const) {
    const calls = Array.from({ length: count }, (_, i) => ({ name: "Bash", args: { command: `send ${i} ${"\u00e9 \u{1f389} ".repeat(size / 5)}end ${i}` } }));
    db.run("INSERT INTO messages VALUES (?, ?, 'user', 'one', NULL, 1, NULL, NULL, NULL), (?, ?, 'assistant', '', NULL, 2, ?, NULL, NULL)", [`${chat}-1`, chat, `${chat}-2`, chat, JSON.stringify(calls)]);
    db.run("INSERT INTO tasks (id, text, status, created_source) VALUES (?, 'sent', 'review', ?)", [`card-${chat}`, `message:${chat}-1`]);
    prompts.length = 0;
    const held = [(await gate([chat])).has(chat)];
    const card = cardRequestSources(db, `card-${chat}`);
    expect([chat, card?.delivered?.split(" [...cut] ").length]).toEqual([chat, cuts + 1]);
    expect(await rust(chat)).toMatchObject({ card, held, prompts });
  }
}
