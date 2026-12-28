/**
 * A send confirmation always says what became of it: free text stops the send
 * and the row can say so, and a Google confirmation whose turn died is closed.
 *
 * @covers OUTBOUND-06
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "os";
import { createStreamRegistry } from "../app-context/stream-registry";
import { cancelAsk, deliverAnswer } from "../lib/ask-user-bridge";
import { finalizeOrphanTool } from "../lib/orphan-tool-sweep";
import { _resetOutboundHolds, confirmOutbound, confirmQuestion, type OutboundGateDeps } from "../lib/outbound-gate";
import { CONFIRM_EXPIRED_ERROR, sendOutcomeOf } from "../../shared/outbound-confirm";
import { createToolResponseRoutes } from "./topics-tool-response";

const SK = "topic:confirm-expiry";
const SUMMARY = "Creo un evento in calendario.";
const googleCall = () => ({ id: "g1", name: "mcp__topics__google_call", args: {}, status: "waiting_for_input" });
const mailCall = () => ({ id: "m1", name: "mcp__topics__send_mail", args: {}, status: "waiting_for_input" });

afterEach(() => { cancelAsk(SK); _resetOutboundHolds(); });

describe("free text on a confirmation", () => {
  test("nothing is granted, and the row can say that nothing went out", async () => {
    let schema: unknown;
    const deps: OutboundGateDeps = {
      db: { prepare: () => ({ get: () => undefined }) } as never,
      comment: () => "c",
      deliver: (sessionKey, answers) => deliverAnswer(sessionKey, answers),
      lastToolRow: () => ({ tool_calls: JSON.stringify([{ ...googleCall(), status: "running" }]), blocks: null }),
      paint: (args) => { schema = args.schema; },
    };
    const question = confirmQuestion(SUMMARY, "abcd1234");
    const pending = confirmOutbound(deps, { sessionKey: SK, toolName: "mcp__topics__google_call", header: "Google", summary: SUMMARY, digest: "abcd1234", legMs: 500 });
    setTimeout(() => { deliverAnswer(SK, { [question]: "spostalo alle 15" }); }, 10);
    const outcome = await pending;
    expect(outcome.state).toBe("refused");
    expect(outcome.state === "refused" && outcome.reason).toContain("spostalo alle 15");
    expect(schema).toMatchObject({ questions: [{ confirmation: true }] });
    const row = { ...googleCall(), status: "success", userInputSchema: schema };
    expect(sendOutcomeOf({ ...row, userResponse: { answers: { [question]: "spostalo alle 15" } } })).toBe("not-sent");
    expect(sendOutcomeOf({ ...row, userResponse: { answers: { [question]: " conferma " } } })).toBeNull();
    expect(sendOutcomeOf(row)).toBeNull();
  });
});

describe("a confirmation whose turn died", () => {
  test("the boot sweep closes Google and leaves the mail to its register", () => {
    const google: Record<string, unknown> = googleCall();
    expect(finalizeOrphanTool(google, { now: 100 })).toBe(true);
    expect(google).toMatchObject({ status: "error", error: CONFIRM_EXPIRED_ERROR, endedAt: 100 });
    expect(sendOutcomeOf(google)).toBe("expired");
    const mail: Record<string, unknown> = mailCall();
    finalizeOrphanTool(mail, { now: 100 });
    expect(mail).toMatchObject({ status: "waiting_for_input", askerGone: true });
    const alive: Record<string, unknown> = googleCall();
    expect(finalizeOrphanTool(alive, { childAlive: true, now: 100 })).toBe(false);
  });

  test("the end of the turn closes Google and announces it", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, tool_calls TEXT, blocks TEXT)");
    db.run("INSERT INTO messages VALUES ('a1', ?, NULL)", [JSON.stringify([googleCall(), mailCall()])]);
    const registry = createStreamRegistry({ db, activeStreams: new Map(), turnLedger: { set: () => {} } as never });
    registry.startStream(SK, "a1");
    expect(registry.endStream(SK).map((tc) => tc.id)).toEqual(["g1"]);
    const calls = JSON.parse((db.query("SELECT tool_calls FROM messages").get() as { tool_calls: string }).tool_calls);
    expect(calls[0]).toMatchObject({ status: "error", error: CONFIRM_EXPIRED_ERROR });
    expect(calls[1]).toMatchObject({ status: "waiting_for_input", askerGone: true });
    db.close();
  });

  test("a late click is told it expired instead of failing on the provider", async () => {
    const call = { ...googleCall(), askerGone: true };
    const rows = [{ id: "a1", tool_calls: null, blocks: JSON.stringify([{ kind: "tool", toolCall: call }]) }];
    const patches: unknown[] = [];
    const json = (data: unknown, status = 200) => Response.json(data, { status });
    const ctx = {
      APP_DATA_DIR: tmpdir(),
      db: {
        prepare: () => ({ get: () => undefined, all: () => rows, run: () => {} }),
        query: () => ({ get: () => null, all: () => [] }),
        transaction: (fn: (...a: unknown[]) => unknown) => fn,
      },
      loadActiveThread: () => rows.map((r) => ({ id: r.id })),
      json,
      errorResponse: (status: number, error: string) => json({ error }, status),
      readJSON: (req: Request) => req.json(),
      broadcastToAll: () => {},
      getTopicBySessionKey: () => ({ id: "t", name: "Chat", sessionKey: SK }),
      updateToolCallFields: (_s: string, _t: string, patch: unknown) => { patches.push(patch); },
    } as never;
    const provider = () => { throw new Error("the provider must not be asked"); };
    const route = createToolResponseRoutes(ctx, { resolveProvider: provider, answerRelay: {} as never });
    const url = new URL("http://topics.test/api/chat/tool-response");
    const body = JSON.stringify({ sessionKey: SK, toolCallId: "g1", response: { kind: "questions", answers: { q: "Annulla" } } });
    const res = (await route(new Request(url, { method: "POST", body }), url, url.pathname, "POST"))!;
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "confirm_expired", error: CONFIRM_EXPIRED_ERROR });
    expect(patches).toEqual([{ status: "error", error: CONFIRM_EXPIRED_ERROR }]);
  });
});
