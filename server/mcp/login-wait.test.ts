/**
 * @covers BROWSER-LOGIN-01
 */
import { describe, expect, it } from "bun:test";
import { hasLeftLogin, looksLikeLogin, waitForLoginExit } from "./login-wait";

describe("login detection", () => {
  it("recognises login and second-factor pages", () => {
    expect(looksLikeLogin("https://github.com/login")).toBe(true);
    expect(looksLikeLogin("https://github.com/sessions/two-factor")).toBe(true);
    expect(looksLikeLogin("https://accounts.example.test/o/start")).toBe(true);
    expect(looksLikeLogin("https://github.com/support")).toBe(false);
  });

  it("leaves the login only for a different, non-login page", () => {
    const start = "https://github.com/login";
    expect(hasLeftLogin(start, start)).toBe(false);
    expect(hasLeftLogin(start, "https://github.com/sessions/two-factor")).toBe(false);
    expect(hasLeftLogin(start, "https://github.com/")).toBe(true);
    expect(hasLeftLogin(start, "about:blank")).toBe(false);
  });
});

describe("waitForLoginExit", () => {
  it("resolves logged_in once the page leaves the login", async () => {
    const urls = ["https://x.test/login", "https://x.test/login", "https://x.test/home"];
    let i = 0;
    const r = await waitForLoginExit({
      startUrl: "https://x.test/login",
      readUrl: async () => urls[Math.min(i++, urls.length - 1)],
      timeoutMs: 1000, intervalMs: 1, sleep: async () => {},
    });
    expect(r).toEqual({ status: "logged_in", url: "https://x.test/home" });
  });

  it("times out with the tab still on the login", async () => {
    let t = 0;
    const r = await waitForLoginExit({
      startUrl: "https://x.test/login",
      readUrl: async () => "https://x.test/login",
      timeoutMs: 30 * 60_000, intervalMs: 60_000, sleep: async () => { t += 60_000; }, now: () => t,
    });
    expect(r.status).toBe("timeout");
  });
});

describe("callRequestLogin", () => {
  it("opens a new named tab, raises it detached, then reports logged_in", async () => {
    const { callRequestLogin } = await import("./browser-pane-tools");
    const calls: string[] = [];
    let statusReads = 0;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(`${url.split("/browser/")[1]} ${init?.body ?? ""}`);
      if (url.endsWith("/open-pane")) return Response.json({ url: "https://x.test/login", title: "", contextId: "ctx1" });
      if (url.endsWith("/status")) return Response.json({ url: ++statusReads > 1 ? "https://x.test/home" : "https://x.test/login" });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const out = await callRequestLogin(
      { baseUrl: "http://127.0.0.1:1", sessionKey: "s" } as never,
      { url: "https://x.test/login", detached: true },
      fetchImpl,
      async () => {},
    );
    expect(out).toContain("logged_in");
    expect(calls[0]).toContain('"name":"Login x.test"');
    expect(calls[1]).toContain('"loginRequest":true');
    expect(calls[1]).toContain('"detached":true');
    // The wait ended: the server is told, so a popped-out window goes back to main.
    expect(calls.at(-1)).toBe('login-done {"contextId":"ctx1","reason":"logged_in"}');
  });

  it("tells the server the wait ran out after 30 minutes", async () => {
    const { callRequestLogin } = await import("./browser-pane-tools");
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(`${url.split("/browser/")[1]} ${init?.body ?? ""}`);
      if (url.endsWith("/status")) return Response.json({ url: "https://x.test/login" });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const out = await callRequestLogin(
      { baseUrl: "http://127.0.0.1:1", sessionKey: "s" } as never,
      { resume: { contextId: "ctx1", startUrl: "https://x.test/login", deadline: Date.now() - 1 } },
      fetchImpl,
      async () => {},
    );
    expect(out).toContain("needs_input");
    expect(calls.at(-1)).toBe('login-done {"contextId":"ctx1","reason":"timeout"}');
  });

  it("does not announce the end of a wait that is still going on", async () => {
    const { callRequestLogin } = await import("./browser-pane-tools");
    const calls: string[] = [];
    let t = Date.now();
    const realNow = Date.now;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(`${url.split("/browser/")[1]} ${init?.body ?? ""}`);
      return Response.json({ url: "https://x.test/login" });
    }) as unknown as typeof fetch;
    Date.now = () => t;
    try {
      const out = await callRequestLogin(
        { baseUrl: "http://127.0.0.1:1", sessionKey: "s" } as never,
        { resume: { contextId: "ctx1", startUrl: "https://x.test/login", deadline: t + 30 * 60_000 } },
        fetchImpl,
        async (ms) => { t += ms; },
      );
      expect(out).toContain("waiting");
    } finally {
      Date.now = realNow;
    }
    expect(calls.some((c) => c.startsWith("login-done"))).toBe(false);
  });
});

describe("callRequestLogin session scan", () => {
  async function fakeHome(withCookies: boolean): Promise<string> {
    const { mkdtempSync, mkdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { execFileSync } = await import("node:child_process");
    const home = mkdtempSync(join(tmpdir(), "topics-fakehome-"));
    if (withCookies) {
      const dir = join(home, "Library/Application Support/net.imput.helium/Default");
      mkdirSync(dir, { recursive: true });
      const sql = "CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, encrypted_value BLOB, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER);"
        + "INSERT INTO cookies VALUES ('.x.test','sid','/',x'763130aa',0,1,1,-1);";
      execFileSync("sqlite3", [join(dir, "Cookies"), sql]);
    }
    return home;
  }

  function bridge(calls: string[]) {
    let landed = false;
    return (async (url: string, init?: RequestInit) => {
      calls.push(`${url.split("/browser/")[1]} ${init?.body ?? ""}`);
      if (url.endsWith("/open-pane")) {
        const requested = JSON.parse(String(init?.body)).url as string;
        // After the import the site redirects the login page to the app.
        const out = landed && requested.endsWith("/login") ? "https://x.test/app" : requested;
        return Response.json({ url: out, title: "", contextId: "ctx1" });
      }
      if (url.endsWith("/import-chrome")) { landed = true; return Response.json({ ok: true, imported: 1 }); }
      if (url.endsWith("/status")) return Response.json({ url: "https://x.test/app" });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
  }

  it("answers logged_in citing Helium and never opens the login tab", async () => {
    const { callRequestLogin } = await import("./browser-pane-tools");
    const { scanBrowsersForDomains } = await import("../integrations/chrome-cookies");
    const home = await fakeHome(true);
    const calls: string[] = [];
    const out = await callRequestLogin(
      { baseUrl: "http://127.0.0.1:1", sessionKey: "s" } as never,
      { url: "https://x.test/login" },
      bridge(calls),
      async () => {},
      (domains) => scanBrowsersForDomains({ domains, home }),
    );
    expect(out).toContain("logged_in");
    expect(out).toContain("Helium");
    expect(calls.some((c) => c.startsWith("import-chrome") && c.includes('"browser":"helium"'))).toBe(true);
    expect(calls.some((c) => c.startsWith("focus-pane"))).toBe(false);
    // The login page is only ever navigated to after the session is in the pane.
    const importAt = calls.findIndex((c) => c.startsWith("import-chrome"));
    const loginAt = calls.findIndex((c) => c.startsWith("open-pane") && c.includes("/login"));
    expect(loginAt).toBeGreaterThan(importAt);
  });

  it("opens the login tab as usual when no browser has a session", async () => {
    const { callRequestLogin } = await import("./browser-pane-tools");
    const { scanBrowsersForDomains } = await import("../integrations/chrome-cookies");
    const home = await fakeHome(false);
    const calls: string[] = [];
    const out = await callRequestLogin(
      { baseUrl: "http://127.0.0.1:1", sessionKey: "s" } as never,
      { url: "https://x.test/login", detached: true },
      bridge(calls),
      async () => {},
      (domains) => scanBrowsersForDomains({ domains, home }),
    );
    expect(out).toContain("logged_in");
    expect(out).not.toContain("imported");
    expect(calls.some((c) => c.startsWith("import-chrome"))).toBe(false);
    expect(calls[0]).toContain('"url":"https://x.test/login"');
    expect(calls.some((c) => c.startsWith("focus-pane") && c.includes('"loginRequest":true'))).toBe(true);
  });
});
