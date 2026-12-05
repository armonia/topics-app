/**
 * The saving-phase hold as a unit: what is held, how it leaves, what survives a restart.
 *
 * @covers USAGE-34
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetBudgetsCacheForTests } from "../lib/saving-phase";
import { createSavingHold, formatUntil, LATER_LABEL, MAX_HELD, panelQuestion, PROCEED_LABEL, type SavingHold, type SavingHoldDeps } from "./saving-hold";
import type { ToolCall } from "../types";

const T0 = Date.parse("2026-12-05T12:00:00+01:00");
const UNTIL = Date.parse("2026-12-06T10:30:00+01:00");
const SK = "topic:abc";

let dir: string;
let clock: number;
let timers: Array<{ fn: () => void; at: number; live: boolean }>;
let sent: Array<{ sessionKey: string; payload: string }>;
let rows: Array<{ kind: "user" | "panel"; text?: string; key?: string | null; call?: ToolCall }>;
let settled: Array<{ toolCallId: string; answer: string }>;
let folder: string | null;
let hold: SavingHold | null;

const writeBudgets = (until: number | null) => {
  writeFileSync(join(dir, "budgets.json"), JSON.stringify({
    ...(until === null ? {} : { risparmio: { until: new Date(until).toISOString() } }),
    projects: { Giochi: { match: ["-tmp-giochi"], priority: "bassa", label: "Giochi" }, Office: { match: ["-tmp-office"], priority: "alta" } },
  }));
  resetBudgetsCacheForTests();
};

const make = (over: Partial<SavingHoldDeps> = {}): SavingHold => {
  hold?.dispose();
  hold = createSavingHold({
    file: join(dir, "holds.json"),
    now: () => clock,
    folderOf: () => folder,
    storeUserRow: (_sk, text, key) => { rows.push({ kind: "user", text, key }); return `row-${rows.length}`; },
    paintPanel: (_sk, call) => { rows.push({ kind: "panel", call }); return `row-${rows.length}`; },
    settlePanel: (_sk, panel, answer) => { settled.push({ toolCallId: panel.toolCallId, answer }); },
    resend: async (sessionKey, payload) => { sent.push({ sessionKey, payload }); },
    log: () => {},
    setTimer: (fn, ms) => { const t = { fn: () => { t.live = false; fn(); }, at: clock + ms, live: true }; timers.push(t); return t; },
    clearTimer: (t) => { (t as { live: boolean }).live = false; },
    ...over,
  });
  return hold;
};
const liveTimers = () => timers.filter((t) => t.live);
const composer = (text: string, key = `k-${Math.random()}`) => ({ sessionKey: SK, text, body: { sessionKey: SK, messages: [{ role: "user", content: text }], origin: "composer", clientMessageId: key } });
const flush = () => new Promise((r) => setTimeout(r, 0));
const answerOf = (h: SavingHold, label: string) => {
  const panel = rows.filter((r) => r.kind === "panel").at(-1)!.call!;
  return h.answer(SK, panel.id, { [panelQuestion(UNTIL, "Giochi")]: label });
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "saving-hold-"));
  process.env.USAGE_HUB_BUDGETS = join(dir, "budgets.json");
  clock = T0; timers = []; sent = []; rows = []; settled = []; folder = "/tmp/giochi"; hold = null;
  writeBudgets(UNTIL);
});
afterEach(() => {
  hold?.dispose();
  delete process.env.USAGE_HUB_BUDGETS;
  resetBudgetsCacheForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("what is held", () => {
  test("a composer message in a non-work project during the phase is held: row, panel, nothing sent", () => {
    const h = make();
    expect(h.intercept(composer("rifai la UI"))).toEqual({ held: true, until: UNTIL });
    expect(rows.map((r) => r.kind)).toEqual(["user", "panel"]);
    expect(rows[0]!.text).toBe("rifai la UI");
    const call = rows[1]!.call!;
    expect(call.status).toBe("waiting_for_input");
    const q = (call.userInputSchema as { questions: Array<{ question: string; options: Array<{ label: string }> }> }).questions[0]!;
    expect(q.question).toBe(`Fase risparmio fino a ${formatUntil(UNTIL)}: Giochi è un progetto non lavorativo. Procedo comunque?`);
    expect(q.options.map((o) => o.label)).toEqual([PROCEED_LABEL, LATER_LABEL]);
    expect(sent).toEqual([]);
  });

  test("the panel is a panel of actions: the client draws two buttons, not the form", () => {
    make().intercept(composer("rifai la UI"));
    const schema = rows[1]!.call!.userInputSchema as { kind: string; questions: Array<{ header: string; actions?: boolean }> };
    expect(schema.kind).toBe("questions");
    expect(schema.questions).toHaveLength(1);
    expect(schema.questions[0]!.header).toBe("Fase risparmio");
    expect(schema.questions[0]!.actions).toBe(true);
  });

  test("a work project passes", () => {
    folder = "/tmp/office";
    expect(make().intercept(composer("ciao"))).toBeNull();
    expect(rows).toEqual([]);
  });

  test("an expired phase passes, and so does no phase at all", () => {
    clock = UNTIL + 1;
    expect(make().intercept(composer("ciao"))).toBeNull();
    clock = T0; writeBudgets(null);
    expect(make().intercept(composer("ciao"))).toBeNull();
  });

  test("a broken budgets file passes", () => {
    writeFileSync(join(dir, "budgets.json"), "{ nope"); resetBudgetsCacheForTests();
    expect(make().intercept(composer("ciao"))).toBeNull();
  });

  test("a chat without a folder passes", () => {
    folder = null;
    expect(make().intercept(composer("ciao"))).toBeNull();
  });

  test("a message that cannot be stored passes as a normal turn (fail open)", () => {
    expect(make({ storeUserRow: () => null }).intercept(composer("ciao"))).toBeNull();
  });

  test("a panel that cannot be painted passes, reusing the row already written (no doubled message)", () => {
    expect(make({ paintPanel: () => null }).intercept(composer("ciao"))).toEqual({ pass: true, storedRow: "row-1" });
    expect(sent).toEqual([]);
  });

  test("a state file that cannot be written still holds the message, in memory", () => {
    writeFileSync(join(dir, "blocked"), "a file where a directory is needed");
    const h = make({ file: join(dir, "blocked", "holds.json") });
    expect(h.intercept(composer("ciao"))).toEqual({ held: true, until: UNTIL });
    expect(h.peek(SK)).toEqual({ state: "pending", held: 1 });
  });
});

describe("the date the panel shows", () => {
  test("is the end of the phase, hour and minute of the device's own zone", () => {
    const shown = formatUntil(UNTIL).match(/(\d{2}):(\d{2})$/)!;
    const at = new Date(UNTIL);
    expect([Number(shown[1]), Number(shown[2])]).toEqual([at.getHours(), at.getMinutes()]);
  });
  test("10:30 in Rome is written 10:30 there and 09:30 in UTC, on the right day", () => {
    expect(formatUntil(UNTIL, "Europe/Rome")).toBe("dom 06/12 10:30");
    expect(formatUntil(UNTIL, "UTC")).toBe("dom 06/12 09:30");
    expect(panelQuestion(UNTIL, "Giochi", "Europe/Rome")).toBe("Fase risparmio fino a dom 06/12 10:30: Giochi è un progetto non lavorativo. Procedo comunque?");
  });
  test("midnight is 00:xx, never 24:xx", () => {
    expect(formatUntil(Date.parse("2026-12-06T00:05:00+01:00"), "Europe/Rome")).toBe("dom 06/12 00:05");
  });
});

describe("Procedi", () => {
  test("sends the held message as it was written, once, and unlocks the chat", async () => {
    const h = make();
    h.intercept(composer("rifai la UI", "key-1"));
    expect(answerOf(h, PROCEED_LABEL)).toBe("proceed");
    await flush();
    expect(sent).toHaveLength(1);
    const body = JSON.parse(sent[0]!.payload);
    expect(body.messages).toEqual([{ role: "user", content: "rifai la UI" }]);
    expect(body.clientMessageId).toBe("key-1");
    expect(body.savingStoredRow).toBe("row-1");
    expect(settled.at(-1)!.answer).toBe(PROCEED_LABEL);
    // unlocked until the phase ends
    expect(h.intercept(composer("e poi?"))).toBeNull();
    expect(liveTimers()).toHaveLength(0);
  });

  test("the unlock ends with the phase", async () => {
    const h = make();
    h.intercept(composer("uno"));
    answerOf(h, PROCEED_LABEL);
    await flush();
    clock = UNTIL + 1;
    writeBudgets(UNTIL + 7 * 86400000);
    expect(h.intercept(composer("due"))).toEqual({ held: true, until: UNTIL + 7 * 86400000 });
  });

  test("typing «procedi» while a panel is open is the same", async () => {
    const h = make();
    h.intercept(composer("rifai la UI"));
    expect(h.intercept(composer("procedi"))).toEqual({ released: true });
    await flush();
    expect(sent.map((s) => JSON.parse(s.payload).messages[0].content)).toEqual(["rifai la UI"]);
    expect(rows.filter((r) => r.kind === "user").map((r) => r.text)).toEqual(["rifai la UI"]);
  });

  test("typing «procedi» after «Lascia» sends what was left", async () => {
    const h = make();
    h.intercept(composer("rifai la UI"));
    answerOf(h, LATER_LABEL);
    expect(h.intercept(composer("vai"))).toEqual({ released: true });
    await flush();
    expect(sent).toHaveLength(1);
    expect(liveTimers()).toHaveLength(0);
  });

  test("«procedi» with nothing held is an ordinary message of the chat, held like any other", () => {
    const h = make();
    expect(h.intercept(composer("ok"))).toEqual({ held: true, until: UNTIL });
  });

  test("two held messages go out in order, one panel only", async () => {
    const h = make();
    h.intercept(composer("primo"));
    h.intercept(composer("secondo"));
    expect(rows.filter((r) => r.kind === "panel")).toHaveLength(1);
    answerOf(h, PROCEED_LABEL);
    await flush();
    expect(sent.map((s) => JSON.parse(s.payload).messages[0].content)).toEqual(["primo", "secondo"]);
  });

  test("the chat keeps the newest messages only, up to the cap", async () => {
    const h = make();
    for (let i = 0; i < MAX_HELD + 3; i++) h.intercept(composer(`m${i}`));
    expect(h.peek(SK)!.held).toBe(MAX_HELD);
    answerOf(h, PROCEED_LABEL);
    await flush();
    expect(sent).toHaveLength(MAX_HELD);
    expect(JSON.parse(sent[0]!.payload).messages[0].content).toBe("m3");
  });

  test("a second click on the same panel sends nothing twice", async () => {
    const h = make();
    h.intercept(composer("uno"));
    const panel = rows.at(-1)!.call!;
    h.answer(SK, panel.id, { q: PROCEED_LABEL });
    h.answer(SK, panel.id, { q: PROCEED_LABEL });
    await flush();
    expect(sent).toHaveLength(1);
  });
});

describe("Lascia per dopo il reset", () => {
  test("nothing goes now, one timer at the end of the phase sends it", async () => {
    const h = make();
    h.intercept(composer("rifai la UI"));
    expect(liveTimers()).toHaveLength(1);
    expect(answerOf(h, LATER_LABEL)).toBe("later");
    expect(sent).toEqual([]);
    // still one timer for the chat: the arm replaced the old one
    expect(liveTimers()).toHaveLength(1);
    expect(liveTimers()[0]!.at).toBe(UNTIL);
    clock = UNTIL;
    liveTimers()[0]!.fn();
    await flush();
    expect(sent.map((s) => JSON.parse(s.payload).messages[0].content)).toEqual(["rifai la UI"]);
    expect(h.peek(SK)).toBeNull();
    expect(liveTimers()).toHaveLength(0);
  });

  test("a next message asks again, and Procedi then sends both", async () => {
    const h = make();
    h.intercept(composer("primo"));
    answerOf(h, LATER_LABEL);
    expect(h.intercept(composer("secondo"))).toEqual({ held: true, until: UNTIL });
    expect(rows.filter((r) => r.kind === "panel")).toHaveLength(2);
    answerOf(h, PROCEED_LABEL);
    await flush();
    expect(sent.map((s) => JSON.parse(s.payload).messages[0].content)).toEqual(["primo", "secondo"]);
    expect(liveTimers()).toHaveLength(0);
  });

  test("a panel nobody answered ends with the phase: the message goes and the panel is settled", async () => {
    const h = make();
    h.intercept(composer("rifai la UI"));
    clock = UNTIL;
    liveTimers()[0]!.fn();
    await flush();
    expect(sent).toHaveLength(1);
    expect(settled.at(-1)!.answer).toContain("fine della fase");
  });

  test("a timer that fires early re-arms instead of sending", async () => {
    const h = make();
    h.intercept(composer("rifai la UI"));
    clock = UNTIL - 1000;
    liveTimers()[0]!.fn();
    await flush();
    expect(sent).toEqual([]);
    expect(liveTimers()).toHaveLength(1);
  });
});

describe("it survives a restart", () => {
  test("a held message is in the file and comes back with its timer", async () => {
    make().intercept(composer("rifai la UI"));
    expect(existsSync(join(dir, "holds.json"))).toBe(true);
    const h2 = make();
    expect(h2.peek(SK)).toEqual({ state: "pending", held: 1 });
    const t = liveTimers().at(-1)!;
    expect(t.at).toBe(UNTIL);
    clock = UNTIL; t.fn();
    await flush();
    expect(sent).toHaveLength(1);
  });

  test("the panel of a held message is still answerable after the restart", async () => {
    const h = make();
    h.intercept(composer("rifai la UI"));
    const panel = rows.at(-1)!.call!;
    const h2 = make();
    expect(h2.owns(SK, panel.id)).toBe(true);
    expect(h2.answer(SK, panel.id, { q: PROCEED_LABEL })).toBe("proceed");
    await flush();
    expect(sent).toHaveLength(1);
  });

  test("a deadline already past at boot sends after a short delay, not before the server answers", () => {
    make().intercept(composer("rifai la UI"));
    clock = UNTIL + 3600_000;
    timers = [];
    make();
    expect(liveTimers()).toHaveLength(1);
    expect(liveTimers()[0]!.at - clock).toBeGreaterThanOrEqual(10_000);
  });

  test("an unreadable state file starts empty", () => {
    writeFileSync(join(dir, "holds.json"), "not json");
    expect(make().peek(SK)).toBeNull();
  });
});

describe("clicks that are not for this module", () => {
  test("a tool call it did not paint is not owned", () => {
    const h = make();
    h.intercept(composer("uno"));
    expect(h.owns(SK, "toolu_other")).toBe(false);
    expect(h.answer(SK, "toolu_other", { q: PROCEED_LABEL })).toBeNull();
  });
  test("a confirm word typed in the form's free-text line is a yes", async () => {
    const h = make();
    h.intercept(composer("uno"));
    const panel = rows.at(-1)!.call!;
    expect(h.answer(SK, panel.id, { q: "procedi" })).toBe("proceed");
    await flush();
    expect(sent).toHaveLength(1);
  });
  test("an answer that names neither button changes nothing", () => {
    const h = make();
    h.intercept(composer("uno"));
    const panel = rows.at(-1)!.call!;
    expect(h.answer(SK, panel.id, { q: "boh" })).toBeNull();
    expect(h.peek(SK)).toEqual({ state: "pending", held: 1 });
  });
});

test("the state file holds the request itself", () => {
  make().intercept(composer("rifai la UI", "key-9"));
  const file = JSON.parse(readFileSync(join(dir, "holds.json"), "utf8"));
  expect(JSON.parse(file.sessions[SK].bodies[0]).clientMessageId).toBe("key-9");
});
