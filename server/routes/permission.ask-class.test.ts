/**
 * The `ask-user` leg through the real router: only a question with a person
 * class opens a wait.
 * @covers OPENQ-12
 */
import { describe, expect, test } from "bun:test";
import { createPermissionRouter } from "./permission";
import { cancelAsk, hasPendingAsk } from "../lib/ask-user-bridge";
import { USER_ASK_REFUSAL } from "../../shared/ask-class";

const router = createPermissionRouter({
  db: { prepare: () => ({ get: () => undefined, all: () => [] }), query: () => ({ get: () => null }) },
  loadActiveThread: () => [],
  json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
  readJSON: (req: Request) => req.json(),
  matchRoute: (pathname: string, pattern: string) => {
    const m = pattern === "/api/sessions/:sessionKey/ask-user" && /^\/api\/sessions\/([^/]+)\/ask-user$/.exec(pathname);
    return m ? { sessionKey: m[1]! } : null;
  },
} as never, {});

async function ask(sessionKey: string, classes: Array<string | undefined>) {
  const path = `/api/sessions/${sessionKey}/ask-user`;
  const questions = classes.map((c) => ({ question: "Spend 40?", class: c }));
  const req = new Request(`http://x${path}`, { method: "POST", body: JSON.stringify({ questions, legMs: 100 }) });
  return (await router(req, new URL(req.url), path, "POST"))!.json();
}

describe("the class of a blocking question", () => {
  test("no class, or a technical one, is refused and opens no wait", async () => {
    for (const [i, classes] of [[undefined], ["technical"], ["money", "technical"]].entries()) {
      expect(await ask(`ask:unclassed-${i}`, classes)).toEqual({ cancelled: true, reason: USER_ASK_REFUSAL });
      expect(hasPendingAsk(`ask:unclassed-${i}`)).toBe(false);
    }
  });

  test("a path is refused and a long question is waited on", async () => {
    const say = async (sk: string, question: string) => {
      const path = `/api/sessions/${sk}/ask-user`;
      const req = new Request(`http://x${path}`, { method: "POST", body: JSON.stringify({ questions: [{ question, class: "money" }], legMs: 100 }) });
      return (await router(req, new URL(req.url), path, "POST"))!.json();
    };
    expect((await say("ask:path", "Cancello /srv/copie?")).reason).toContain("holds a file path");
    expect(hasPendingAsk("ask:path")).toBe(false);
    expect(await say("ask:long", "Attivo il piano? Il rischio è che si rinnovi da solo. ".repeat(6))).toEqual({ pending: true });
    cancelAsk("ask:long", "test over");
  });

  test("a person class is waited on", async () => {
    expect(await ask("ask:money", ["money"])).toEqual({ pending: true });
    expect(hasPendingAsk("ask:money")).toBe(true);
    cancelAsk("ask:money", "test over");
  });
});
