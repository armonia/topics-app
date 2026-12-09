/**
 * What the person is told when a pause opens: the bell row, the owner's
 * channel and the push with the Continua / Pausa fino a domani buttons, each
 * naming the points, the limit and the two heaviest chats or cards with their
 * model.
 * @covers USAGE-30, USAGE-35
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { announcePauseOpened, type PauseAnnounceDeps } from "./project-pause-announce";
import { isBoardActionPath, MAX_NOTIFY_ACTIONS } from "../../shared/notify-actions";

function fixture(over: Partial<PauseAnnounceDeps> = {}) {
  const out = { notices: [] as Array<{ body: string }>, alerts: [] as string[], pushes: [] as Array<Record<string, unknown>> };
  const deps: PauseAnnounceDeps = {
    baseUrl: "http://x",
    nameOf: () => "acme",
    limitOf: () => 10,
    topChats: () => [
      { title: "Landing", surface: "chat", points24h: 6.2, model: "opus" },
      { title: "Fix login", surface: "card", points24h: 3.1, model: null },
      { title: "third", surface: "chat", points24h: 1, model: "sonnet" },
    ],
    recordNotice: (n) => out.notices.push(n),
    sendAlert: (t) => { out.alerts.push(t); },
    sendPush: (p) => { out.pushes.push(p); },
    ...over,
  };
  return { out, deps };
}

describe("announcePauseOpened", () => {
  test("the alert names points, limit, the two heaviest with their model, and the link", () => {
    const { out, deps } = fixture();
    announcePauseOpened(deps, "acme-1", 10.4);
    const text = out.alerts[0]!;
    expect(text).toContain("10.4");
    expect(text).toContain("10");
    expect(text).toContain("Landing");
    expect(text).toContain("opus");
    expect(text).toContain("Fix login");
    expect(text).not.toContain("third");
    expect(text).toContain("http://x/?project=acme-1");
    expect(out.notices[0]!.body).toContain("Landing");
  });

  test("the push carries the two buttons that fit a notification, each a call the service worker may run", () => {
    const { out, deps } = fixture();
    announcePauseOpened(deps, "acme-1", 10.4);
    const push = out.pushes[0] as { actions: Array<{ id: string; title: string }>; requests: Record<string, { method: string; path: string }>; url: string };
    expect(push.actions.map((a) => a.title)).toEqual(["Continua", "Pausa fino a domani"]);
    expect(push.requests["quota-continue"]).toMatchObject({ method: "POST", path: "/api/projects/acme-1/quota/continue" });
    expect(push.actions.length).toBeLessThanOrEqual(MAX_NOTIFY_ACTIONS);
    expect(Object.keys(push.requests)).toEqual(["quota-continue", "quota-hold"]);
    expect(push.requests["quota-hold"]).toMatchObject({ method: "POST", path: "/api/projects/acme-1/quota/hold" });
    for (const r of Object.values(push.requests)) expect(isBoardActionPath(r.path)).toBe(true);
  });

  test("alert and bell name Allunga and the unit", () => {
    const { out, deps } = fixture({ unitOf: () => "currency", limitOf: () => 500 });
    announcePauseOpened(deps, "acme-1", 612);
    expect(out.alerts[0]).toContain("Allunga");
    expect(out.alerts[0]).toContain("6.12");
    expect(out.alerts[0]).toContain("5.00");
    expect(out.notices[0]!.body).toContain("extend");
    const second = fixture();
    announcePauseOpened(second.deps, "acme-1", 10.4);
    expect(second.out.alerts[0]).toContain("10.4 punti");
  });

  test("a failing ranking or a failing channel does not stop the rest", () => {
    const { out, deps } = fixture({ topChats: () => { throw new Error("no transcripts"); }, sendAlert: () => { throw new Error("spawn failed"); } });
    announcePauseOpened(deps, "acme-1", null);
    expect(out.notices).toHaveLength(1);
    expect(out.pushes).toHaveLength(1);
  });

  test("a push with no device and no owner channel still lands somewhere that reads", async () => {
    const unreached: string[] = [];
    const { deps } = fixture({
      sendAlert: () => false,
      sendPush: () => ({ delivered: 0 }),
      onUnreached: (t) => unreached.push(t),
    });
    await announcePauseOpened(deps, "acme-1", 10.4);
    expect(unreached).toHaveLength(1);
    expect(unreached[0]).toContain("acme");
  });

  test("the fallback stays quiet when either channel reached someone", async () => {
    const unreached: string[] = [];
    const viaAlert = fixture({ sendAlert: () => true, sendPush: () => ({ delivered: 0 }), onUnreached: (t) => unreached.push(t) });
    await announcePauseOpened(viaAlert.deps, "acme-1", 10.4);
    const viaPush = fixture({ sendAlert: () => false, sendPush: () => ({ delivered: 2 }), onUnreached: (t) => unreached.push(t) });
    await announcePauseOpened(viaPush.deps, "acme-1", 10.4);
    expect(unreached).toEqual([]);
  });

  test("the service worker accepts the same three paths", () => {
    const sw = readFileSync(join(import.meta.dir, "..", "..", "public", "sw.js"), "utf-8");
    expect(sw).toContain("quota\\/(continue|extend|hold)");
  });
});
