/**
 * The send route to terminals: a terminal that is gone is 404, a terminal that is
 * there but does not accept text without Enter (Terminal.app) is 422, with the reason.
 * Before, the 404 made whoever was writing believe the terminal had vanished.
 * @covers LIVETERM-03
 */
import { test, expect } from "bun:test";
import { createLiveTerminalsRouter } from "./live-terminals";
import { createLiveTerminals, type Runner } from "../lib/live-terminals";
import type { AppContext } from "../types";

const ctx = {
  json: (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
  errorResponse: (status: number, message: string) =>
    new Response(JSON.stringify({ error: message }), { status, headers: { "Content-Type": "application/json" } }),
  readJSON: async (req: Request) => req.json(),
} as unknown as AppContext;

/** A real service on top of a fake runner: it shows what reaches osascript. */
function terminalService(osascriptAnswer: string) {
  const calls: Array<[string, string[]]> = [];
  const run: Runner = async (file, args) => {
    calls.push([file, args]);
    return file === "osascript" ? osascriptAnswer : "";
  };
  const svc = createLiveTerminals({
    topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
    run, sources: { tmux: false, terminal: true },
  });
  return { svc, calls };
}

async function postSend(svc: ReturnType<typeof createLiveTerminals>, id: string, body: unknown) {
  const route = createLiveTerminalsRouter(ctx, svc);
  const url = new URL(`https://127.0.0.1/api/live-terminals/${encodeURIComponent(id)}/send`);
  const req = new Request(url, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
  const res = await route(req, url, url.pathname, "POST");
  if (!res) throw new Error("la rotta non ha risposto");
  return { status: res.status, body: await res.json() };
}

test("Terminal.app: testo senza Invio è 422 col motivo, e non arriva a osascript", async () => {
  const { svc, calls } = terminalService("ok");
  const r = await postSend(svc, "terminal:ttys004", { text: "prova", enter: false });
  expect(r.status).toBe(422);
  expect(r.body.error).toContain("Terminal.app");
  expect(calls.some(([f]) => f === "osascript")).toBe(false);
});

test("Terminal.app: testo con Invio è 200 e arriva a osascript", async () => {
  const { svc, calls } = terminalService("ok");
  const r = await postSend(svc, "terminal:ttys004", { text: "prova", enter: true });
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ ok: true });
  expect(calls.at(-1)?.[1].slice(-2)).toEqual(["/dev/ttys004", "prova"]);
});

test("Terminal.app: il terminale sparito resta 404", async () => {
  const { svc } = terminalService("missing");
  const r = await postSend(svc, "terminal:ttys004", { text: "prova" });
  expect(r.status).toBe(404);
  expect(r.body.error).toBe("terminal not found");
});

test("GET: la risposta dice come è stato letto Terminal.app, così zero righe non si scambia per «nessun terminale»", async () => {
  const run: Runner = async (file) => {
    if (file === "osascript") throw Object.assign(new Error("Command failed: osascript"), { killed: true });
    return "";
  };
  const svc = createLiveTerminals({
    topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
    run, sources: { tmux: false, terminal: true }, log: () => {},
  });
  const route = createLiveTerminalsRouter(ctx, svc);
  const url = new URL("https://127.0.0.1/api/live-terminals");
  const res = await route(new Request(url), url, url.pathname, "GET");
  if (!res) throw new Error("la rotta non ha risposto");
  const body = await res.json();
  expect(res.status).toBe(200);
  expect(body.terminals).toEqual([]);
  expect(body.terminalApp).toEqual({ state: "unread", readAt: null });
});
