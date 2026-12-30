/**
 * The intake of `POST /api/chat` in Rust held to what the real route of Bun did:
 * same input, same status and body, same rows written and frames sent
 * (`intake.parity.cases.json`).
 *
 *   cargo build --manifest-path native/server-chat-api/Cargo.toml --bin intake_driver
 *   bun test ./native/server-chat-api/intake.parity.test.ts
 *
 * The Rust side runs over a fake port; the "world" it reads is what the real
 * helpers of Bun said on the same database, recorded with the answers.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { recordedCases } from "../recorded";

/** The workspace Bun was recorded in: a preview cuts an answer at a length that counts this path. Nothing is written there. */
const WS = "/tmp/topics-intake-parity/ws";
const cases = recordedCases(import.meta.path);
const DRIVER = process.env.TOPICS_INTAKE_DRIVER ?? join(import.meta.dir, "target/debug", process.platform === "win32" ? "intake_driver.exe" : "intake_driver");

let child: ChildProcess;
const waiting: Array<(line: string) => void> = [];
const ask = (message: unknown) => new Promise<any>((done) => {
  waiting.push((line) => done(JSON.parse(line)));
  child.stdin!.write(`${JSON.stringify(message)}\n`);
});

/** How the fake provider of the case behaves. */
interface ProviderSpec {
  name?: string;
  streaming?: boolean;
  canReattach?: boolean;
  canAdoptWoken?: boolean;
  completion?: string;
  http?: { status: number; contentType: string; text: string };
  routingError?: boolean;
  connected?: boolean;
}
let spec: ProviderSpec = {};

beforeAll(() => {
  child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
});

afterAll(() => {
  child?.stdin!.end();
});

let counter = 0;
/** A chat as Bun's store read it back after saving these extras; ids count up as they did there. */
function topic(): any {
  counter++;
  return cases.take("topic");
}

/** What is compared of a frame: ids and clocks are each side's own. */
const shape = (f: any) => f.type === "topic:updated" ? { type: f.type } : Object.fromEntries(
  ["type", "role", "content", "preview", "error", "reason", "completed", "clientMessageId"].filter((k) => f[k] !== undefined).map((k) => [k, f[k]]),
);
const KINDS = new Set(["message:new", "stream:error", "stream:end", "stream:start"]);

/** What Bun's route answered and broadcast for the next body of the test. */
const bunSide = () => cases.take("route");

async function rustSide(body: string, headers: Record<string, string>, world: Record<string, unknown>) {
  const reply = await ask({ world, body, idempotencyHeader: headers["x-idempotency-key"] });
  return {
    answer: reply.answer,
    frames: reply.effects.filter((e: any) => e[0] === "broadcast" && KINDS.has(e[1].type)).map((e: any) => shape(e[1])),
  };
}

function worldFor(t: any, extra: Record<string, unknown> = {}) {
  return {
    topic: t, internal: false, workspace: WS, workspaceProjects: ["/srv/projects/alpha", "/srv/projects/beta"],
    refs: { known: "/srv/projects/known" },
    provider: { name: spec.name ?? "topics", streaming: spec.streaming !== false, canReattach: spec.canReattach, canAdoptWoken: spec.canAdoptWoken, connected: spec.connected !== false, hasStreamHttp: !!spec.http },
    providers: { [spec.name ?? "topics"]: { name: spec.name ?? "topics", streaming: spec.streaming !== false, canReattach: spec.canReattach, connected: spec.connected !== false, hasStreamHttp: !!spec.http } },
    completion: spec.completion, http: spec.http,
    routingError: spec.routingError ? { message: "route off", code: "topics_routing_incompatible", provider: "claude" } : undefined,
    ...extra,
  };
}

/** Runs one body through Rust and holds it to Bun's side of the same body. */
async function compare(t: any, payload: unknown, world: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const rust = await rustSide(body, headers, worldFor(t, world));
  const bun = bunSide();
  expect(parserWords(rust)).toEqual(parserWords(bun));
  return bun;
}

/** The words of a JSON parse error are each engine's own: only what precedes them is compared. */
const parserWords = (side: any) => JSON.parse(JSON.stringify(side).replace(/(Gateway unreachable: )[^"]*(JSON|line \d+)[^"]*/g, "$1<parser>"));

const user = (content: unknown) => [{ role: "user", content }];

describe("POST /api/chat: refusals", () => {
  test("no body", async () => {
    spec = {};
    for (const body of ["not json", "null", "0", '""', "false"]) await compare(null, body);
  });

  test("a body that is a bare number or string throws", async () => {
    spec = {};
    await compare(null, "5");
    await compare(null, '"text"');
  });

  test("a full id that names no chat", async () => {
    spec = {};
    await compare(null, { sessionKey: "topic:00000000-0000-4000-8000-000000000000", messages: user("x") });
  });

  test("messages missing, empty or not a list", async () => {
    spec = {};
    for (const messages of [undefined, [], "x", null, {}]) {
      await compare(topic(), { sessionKey: `topic:p${counter}`, messages });
    }
  });

  test("a message of invisible control characters", async () => {
    spec = {};
    const t = topic();
    await compare(t, { sessionKey: t.sessionKey, messages: user("\u0001\u0002") }, { blank: true });
  });

  test("a chat limited to a list of tools, on another engine", async () => {
    spec = {};
    let t = topic();
    t = cases.take<any>("limited topic");
    const bun = await compare(t, { sessionKey: t.sessionKey, messages: user("x") });
    expect(bun.answer.body.code).toBe("limited_chat");
  });

  test("an unavailable pinned or named provider", async () => {
    spec = { connected: false };
    const t = topic();
    await compare(t, { sessionKey: t.sessionKey, messages: user("x") });
  });

  test("the routing switch cannot serve the pin", async () => {
    spec = { routingError: true };
    const t = topic();
    await compare(t, { sessionKey: t.sessionKey, messages: user("x") });
  });

  test("reattach and woken on a provider that cannot", async () => {
    spec = {};
    for (const mode of ["reattach", "woken"]) {
      const t = topic();
      await compare(t, { sessionKey: t.sessionKey, messages: [], mode });
    }
  });

  test("a resend under a key already on a row", async () => {
    spec = { streaming: false, completion: "ok" };
    const t = topic();
    const first = bunSide();
    expect(first.answer.status).toBe(200);
    const row = { id: cases.take<string>("stored row") };
    const rust = await rustSide(JSON.stringify({ sessionKey: t.sessionKey, messages: user("hello"), clientMessageId: "k-1" }), {}, worldFor(t, { storedKeys: { "k-1": row.id } }));
    const bun = bunSide();
    expect(rust).toEqual(bun);
    expect(bun.answer.status).toBe(409);
  });

  test("a second message while a turn runs", async () => {
    spec = {};
    const t = topic();
    const running = cases.take<Record<string, unknown>>("running turn");
    const bun = await compare(t, { sessionKey: t.sessionKey, messages: user("second") }, running);
    expect(bun.answer.body.code).toBe("stream_in_flight");
  });
});

describe("POST /api/chat: the message and its commands", () => {
  const commands = [
    "/project", "/project open nowhere", "/project open known", "/project create ??!", "  /project   list", "/project open",
    "/project\ncreate x",
  ];
  for (const command of commands) {
    test(JSON.stringify(command), async () => {
      spec = {};
      const t = topic();
      await compare(t, { sessionKey: t.sessionKey, messages: user(command) });
    });
  }

  test("/project create with a new name", async () => {
    spec = {};
    const t = topic();
    await compare(t, { sessionKey: t.sessionKey, messages: user("/project create fresh-one") });
  });

  test("a message steered into the running turn answers 202", async () => {
    spec = {};
    const t = topic();
    const payload = JSON.stringify({ sessionKey: t.sessionKey, messages: user("and then"), steer: true, clientMessageId: "s-1" });
    const rust = await rustSide(payload, {}, worldFor(t, { streaming: cases.take("steered turn"), steerId: "<id>" }));
    const bun = bunSide();
    rust.answer.body.steerId = bun.answer.body.steerId;
    expect(rust).toEqual(bun);
  });

  test("content that is not a string: the insert fails and the route throws", async () => {
    spec = {};
    const t = topic();
    const bun = await compare(t, { sessionKey: t.sessionKey, messages: user([{ type: "text", text: "x" }]) }, { appendError: "Binding expected" });
    expect(bun.answer).toEqual({ thrown: true });
  });
});

describe("the HTTP fallback", () => {
  const cases: Array<[string, ProviderSpec]> = [
    ["complete()", { streaming: false, completion: "a whole answer" }],
    ["an error status", { streaming: false, http: { status: 500, contentType: "text/plain", text: "boom" } }],
    ["a rate limit by status", { streaming: false, http: { status: 429, contentType: "text/plain", text: "slow down" } }],
    ["a rate limit by text", { streaming: false, http: { status: 529, contentType: "text/plain", text: "Rate-Limit hit" } }],
    ["a JSON answer", { streaming: false, http: { status: 200, contentType: "application/json", text: JSON.stringify({ choices: [{ message: { content: "json answer" } }] }) } }],
    ["an empty JSON answer", { streaming: false, http: { status: 200, contentType: "application/json", text: "{}" } }],
    ["a JSON answer that is not JSON", { streaming: false, http: { status: 200, contentType: "application/json", text: "<html>" } }],
  ];
  for (const [name, provider] of cases) {
    test(name, async () => {
      spec = provider;
      const t = topic();
      const bun = await compare(t, { sessionKey: t.sessionKey, messages: user("question") });
      if (name === "a JSON answer that is not JSON") expect(bun.answer.status).toBe(502);
    });
  }
});

describe("GET /api/chat/steer", () => {
  test("an id this process does not know", async () => {
    for (const query of ["", "?sessionKey=topic:x&id=nope"]) {
      const url = new URL(`http://topics.test/api/chat/steer${query}`);
      const rust = await ask({ op: "steer", world: {}, sessionKey: url.searchParams.get("sessionKey"), id: url.searchParams.get("id") });
      expect(rust.answer).toEqual(cases.take("steer"));
    }
  });
});
