/**
 * Runs JavaScript in the main page of the installed app, which is how the trial
 * presses the app's own buttons: WebView2's debugging port on Windows,
 * WebKitWebDriver on Linux. macOS needs neither (the update is automatic and
 * the quit is AppleScript's).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { openSync } from "node:fs";

/** Answers `null` when the page cannot be reached or is not the app's. */
export interface Webview {
  evaluate(expression: string): Promise<unknown>;
  /** Frees what drives the page; the app itself is left as it is. */
  close(): void;
}

const CDP_PORT = 9333;
const DRIVER_PORT = 4444;

/**
 * The policy that opens the debugging port for any start of the app, the
 * installer's too. In the machine's hive: an elevated app, as it is on a
 * hosted runner, ignores the variable and the person's own hive.
 */
export function openWindowsInspectorPort() {
  const args = `--remote-debugging-port=${CDP_PORT}`;
  process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = args;
  for (const hive of ["HKLM", "HKCU"]) {
    const done = spawnSync(`${process.env.SystemRoot}\\System32\\reg.exe`, ["add", `${hive}\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments`, "/v", "app.exe", "/t", "REG_SZ", "/d", args, "/f"]);
    if (done.status !== 0) throw new Error(`reg add ${hive}: exit ${done.status}`);
  }
}

function cdpEvaluate(url: string, expression: string): Promise<unknown> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    const done = (value: unknown) => {
      clearTimeout(timer);
      socket.close();
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 10_000);
    socket.onerror = () => done(null);
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    socket.onmessage = (event) => {
      const answer = JSON.parse(String(event.data));
      if (answer.id === 1) done(answer.result?.result?.value ?? null);
    };
  });
}

/** `expression` only where the app's bridge is, so a browser pane never answers for the app. */
const inApp = (expression: string) => `(window.__TAURI_INTERNALS__ ? (${expression}) : null)`;

export const windowsWebview: Webview = {
  async evaluate(expression) {
    try {
      const targets = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`, { signal: AbortSignal.timeout(3000) })).json()) as { type: string; webSocketDebuggerUrl: string }[];
      for (const target of targets.filter((t) => t.type === "page")) {
        const value = await cdpEvaluate(target.webSocketDebuggerUrl, inApp(expression));
        if (value !== null) return value;
      }
    } catch {
      // the app is not up, or it is being replaced
    }
    return null;
  },
  close() {},
};

/** What says why the page does not answer: the debugging port's own list, and how WebView2 was started. */
export async function windowsWebviewState(): Promise<string> {
  const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json`, { signal: AbortSignal.timeout(3000) }).then(
    (answer) => answer.text(),
    (error) => String(error),
  );
  const started = spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | Where-Object CommandLine -notmatch '--type=' | ForEach-Object CommandLine"], { encoding: "utf8" }).stdout;
  return `debug port ${CDP_PORT}: ${list.slice(0, 1500)}\nWebView2: ${started.slice(0, 1500)}`;
}

/** WebKitWebDriver starts the app itself, with its own environment. */
export async function linuxWebview(app: string, env: NodeJS.ProcessEnv, log: string): Promise<Webview & { driver: ChildProcess }> {
  const out = openSync(log, "a");
  const driver = spawn("WebKitWebDriver", [`--port=${DRIVER_PORT}`], {
    stdio: ["ignore", out, out],
    env: { ...env, TAURI_AUTOMATION: "true", TAURI_WEBVIEW_AUTOMATION: "true" },
  });
  const call = async (method: string, path: string, body?: unknown, seconds = 10): Promise<any> => {
    const answer = await fetch(`http://127.0.0.1:${DRIVER_PORT}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(seconds * 1000),
    });
    const json = (await answer.json()) as { value: any };
    if (!answer.ok) throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(json.value).slice(0, 300)}`);
    return json.value;
  };
  for (let i = 0; ; i++) {
    try {
      await call("GET", "/status");
      break;
    } catch (error) {
      if (i > 40) throw error;
      await new Promise((done) => setTimeout(done, 250));
    }
  }
  const session = await call(
    "POST",
    "/session",
    { capabilities: { alwaysMatch: { "webkitgtk:browserOptions": { binary: app, args: ["--automation"] } } } },
    90,
  );
  return {
    driver,
    async evaluate(expression) {
      try {
        return await call("POST", `/session/${session.sessionId}/execute/sync`, { script: `return ${inApp(expression)};`, args: [] });
      } catch {
        return null;
      }
    },
    close() {
      driver.kill("SIGTERM");
    },
  };
}
