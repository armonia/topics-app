// @covers OSLINK-02
import { describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { WSData } from "../types";
import { appShellResponse, isThisMachine, openInDesktopApp } from "./desktop-handoff";
import { upgradeWebSocket } from "./ws-upgrade";

/** A socket whose data is what the real upgrade writes for that origin. */
function socket(origin: string, remote = false) {
  let data: WSData | undefined;
  upgradeWebSocket(new Request("https://127.0.0.1:3333/ws", { headers: { origin } }), "/ws",
    { upgrade: (_r: Request, o: any) => { data = o.data; return true; } } as never, null, remote);
  const sent: unknown[] = [];
  return { ws: { data, send: (s: string) => sent.push(JSON.parse(s)) } as unknown as ServerWebSocket<WSData>, sent };
}

const ask = (path: string) => new Request("https://127.0.0.1:3333/api/tabs/open-in-app", { method: "POST", body: JSON.stringify({ path }) });
const activate = async () => true;

describe("handing a link to the desktop app", () => {
  test("the running app of this machine gets the link, the browser windows do not", async () => {
    const shell = socket("tauri://localhost");
    const browser = socket("https://127.0.0.1:3333");
    const res = await openInDesktopApp(ask("/task/abc"), { fromThisMachine: true, sockets: [shell.ws, browser.ws], activate });
    expect(await res.json()).toEqual({ opened: true });
    expect(shell.sent).toEqual([{ type: "open-tab", path: "/tab/task/abc" }]);
    expect(browser.sent).toEqual([]);
  });

  test("the browser keeps the page: app closed, app on another machine, caller elsewhere, activation failed", async () => {
    const shell = socket("tauri://localhost");
    const cases = [
      { fromThisMachine: true, sockets: [socket("https://127.0.0.1:3333").ws], activate },
      { fromThisMachine: true, sockets: [socket("tauri://localhost", true).ws], activate },
      { fromThisMachine: false, sockets: [shell.ws], activate },
      { fromThisMachine: true, sockets: [shell.ws], activate: async () => false },
    ];
    for (const deps of cases) {
      expect(await (await openInDesktopApp(ask("/topic/abc"), deps)).json()).toEqual({ opened: false });
    }
    expect(shell.sent).toEqual([]);
  });

  test("only a Topics permalink is forwarded", async () => {
    const res = await openInDesktopApp(ask("/api/topics"), { fromThisMachine: true, sockets: [], activate });
    expect(res.status).toBe(400);
  });

  test("this machine is loopback or one of its own addresses, never a LAN neighbour", () => {
    const own = () => ["192.168.1.10"];
    expect(isThisMachine("::1", own)).toBe(true);
    expect(isThisMachine("::ffff:192.168.1.10", own)).toBe(true);
    expect(isThisMachine("192.168.1.11", own)).toBe(false);
    expect(isThisMachine(null, own)).toBe(false);
  });
});

describe("the app shell of a navigation", () => {
  const shell = async (site: string | null) => {
    const res = appShellResponse(new Request("https://127.0.0.1:3333/task/abc", site ? { headers: { "sec-fetch-site": site } } : {}), "<head></head>", "");
    return { html: await res.text(), csp: res.headers.get("content-security-policy") };
  };

  test("is stamped only when the navigation started on a Topics page", async () => {
    expect((await shell("same-origin")).html).toContain('<meta name="topics-from-inside">');
    for (const site of ["none", "cross-site", "same-site", null]) {
      expect((await shell(site)).html).toBe("<head></head>");
    }
  });

  test("may be framed by Topics and by the desktop shell only", async () => {
    expect((await shell("cross-site")).csp).toBe("frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost");
  });
});
