/** The TypeScript twin of `src/bin/driver_preview.rs`, and the pipe that talks to it. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createPreviewBrowser } from "../../../server/services/preview-browser";
import { installWebkit } from "../../../server/services/preview-engine-install";
import { createPreviewManager, type PreviewManagerDeps } from "../../../server/services/preview-manager";
import { ensureChatPreview, onChatTurnEnd } from "../../../server/boot/chat-preview";
import { late } from "../../../server/boot/late";

const DRIVER = process.env.TOPICS_PREVIEW_DRIVER
  ?? join(import.meta.dir, "../target/debug", process.platform === "win32" ? "driver_preview.exe" : "driver_preview");

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --no-default-features --features preview`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<{ done: (line: string) => void; failed: (error: Error) => void }> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.done(line));
  child.on("exit", (code) => { for (const w of waiting.splice(0)) w.failed(new Error(`driver exited ${code}`)); });
  return {
    ask(ask: string, input: unknown): Promise<any> {
      return new Promise<string>((done, failed) => {
        waiting.push({ done, failed });
        child.stdin!.write(`${JSON.stringify({ ask, input })}\n`);
      }).then((line) => JSON.parse(line));
    },
    stop: () => void child.stdin!.end(),
  };
}

type Json = any;

/** Answers in turn from a script; the last one repeats. Every question goes in the trace. */
class Scripted {
  trace: Json[] = [];
  now = 0;
  asked = new Map<string, number>();
  abort = new AbortController();
  constructor(readonly setup: Json) {}
  record(event: Json): void { this.trace.push(JSON.parse(JSON.stringify(event))); }
  ask(name: string, args: Json[]): Json {
    this.record([name, args]);
    const n = (this.asked.get(name) ?? 0) + 1;
    this.asked.set(name, n);
    const list = this.setup.answers[name] ?? [];
    const answer = (n <= list.length ? list[n - 1] : list.at(-1)) ?? null;
    if (this.setup.abortOn?.[0] === name && this.setup.abortOn[1] === n) this.abort.abort();
    if (answer && typeof answer === "object" && "throw" in answer) throw new Error(answer.throw);
    return answer;
  }
  log = (message: string, error?: unknown) =>
    this.record(["log", message, error === undefined || error === null ? null : error instanceof Error ? error.message : String(error)]);
}

const sorted = (env: Record<string, string>) => Object.fromEntries(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)));

function managerDeps(s: Scripted): PreviewManagerDeps {
  return {
    ...s.setup.config,
    worktreeOf: (id) => s.ask("worktreeOf", [id]),
    worktreeOfTopic: (id) => s.ask("worktreeOfTopic", [id]),
    touchesInterface: async (wt) => s.ask("touchesInterface", [wt.absPath]),
    postChatMessage: (id, { content, media }) => s.ask("postChatMessage", [id, content, media ?? []]),
    resolveCommand: (id, wt) => s.ask("resolveCommand", [id, wt.absPath]),
    spawn: (cmd, { cwd, env }) => {
      const spec = s.ask("spawn", [cmd, cwd, sorted(env)]);
      const number = s.asked.get("spawn");
      let killed = false;
      return {
        pid: spec.pid,
        alive: () => !killed && (spec.diesAt == null || s.now < spec.diesAt),
        kill: () => { s.record(["kill", number]); killed = true; if (spec.killThrows) throw new Error(spec.killThrows); },
        tail: () => spec.tail ?? "",
      };
    },
    runStep: async (cmd, { cwd, env, timeoutMs }) => s.ask("runStep", [cmd, cwd, sorted(env), timeoutMs]),
    readDeepLink: (file) => s.ask("readDeepLink", [file]),
    probe: async (url) => s.ask("probe", [url]),
    listenerPid: async (port) => s.ask("listenerPid", [port]),
    processCwd: async (pid) => s.ask("processCwd", [pid]),
    realPath: async (path) => { s.record(["realPath", [path]]); return s.setup.realPaths[path] ?? null; },
    fetchPage: async (url) => s.ask("fetchPage", [url]),
    blankShot: (path) => s.ask("blankShot", [path]),
    emptyAppShell: async (url) => s.ask("emptyAppShell", [url]),
    screenshot: async (url, out, { width }) => s.ask("screenshot", [url, out, width]),
    writeVisualProof: async ({ taskId, wt, url, unavailableReason }) =>
      s.ask("writeVisualProof", [taskId, wt.absPath, url, unavailableReason ?? null]) ?? undefined,
    needsVisualProof: (id, wt) => s.ask("needsVisualProof", [id, wt.absPath]),
    screenshotFailure: () => s.ask("screenshotFailure", []),
    currentOutputUrl: (id) => s.ask("currentOutputUrl", [id]),
    setOutputUrl: (id, url) => s.ask("setOutputUrl", [id, url]),
    setPreviewImage: (id, path) => s.ask("setPreviewImage", [id, path]),
    currentPreviewImage: (id) => s.ask("currentPreviewImage", [id]),
    previewEvidenceExists: () => true,
    retirePreview: (id, reason) => s.ask("retirePreview", [id, reason]),
    addReviewNote: (id, { content, media, kind, replaces }) =>
      s.ask("addReviewNote", [id, content, media ?? [], kind ?? "review-note", replaces ?? []]),
    registerProcess: (e) => s.ask("registerProcess", [e.taskId, e.port, e.pid, e.command, e.cwd]),
    unregisterProcess: (id) => s.ask("unregisterProcess", [id]),
    killTree: async (pid) => s.ask("killTree", [pid]),
    knownWorktreePaths: () => s.ask("knownWorktreePaths", []),
    protectedPids: async () => new Set<number>(s.ask("protectedPids", []) ?? []),
    ensureMediaDir: () => s.ask("ensureMediaDir", []),
    admitChatPreview: () => s.ask("admitChatPreview", []),
    portFree: async (port) => s.ask("portFree", [port]),
    now: () => s.now,
    sleep: async (ms) => { s.now += ms; await new Promise<void>((r) => setImmediate(r)); },
    log: s.log,
  };
}

export async function runManager(setup: Json): Promise<Json> {
  const s = new Scripted(setup);
  const realLoad = os.loadavg;
  const cores = Math.max(1, os.cpus().length);
  os.loadavg = () => [(setup.load ?? 0) * cores, 0, 0];
  const before = late.previewManager;
  try {
    const manager = createPreviewManager(managerDeps(s));
    late.previewManager = (setup.lateManager ? undefined : manager) as typeof late.previewManager;
    const run = async (step: Json): Promise<Json> => {
      const [name, id, opts] = step;
      if (name === "prepare") await manager.prepareForReview(id, { explain: opts?.explain, signal: opts?.signal ? s.abort.signal : undefined });
      else if (name === "chat") await manager.ensureForChat(id, { auto: opts?.auto });
      else if (name === "turn") manager.noteChatTurn(id);
      else if (name === "button") await ensureChatPreview(id);
      else if (name === "turnEnd") onChatTurnEnd(id, { clean: opts });
      else if (name === "teardown") await manager.teardown(id);
      else if (name === "teardownAll") await manager.teardownAll();
      else if (name === "settled") await manager.abortSettled(s.abort.signal);
      else if (name === "sweep") return manager.sweepOrphans();
      else if (name === "both") await Promise.all([run(id), run(opts)]);
      else if (name === "advance") s.now += id;
      else if (name === "wait") await new Promise((r) => setTimeout(r, id));
      else throw new Error(`unknown step ${name}`);
      return null;
    };
    for (const step of setup.steps) {
      s.record(["done", step, await run(step), manager.listChats().map((c) => [c.topicId, c.port, c.url])]);
    }
    return s.trace;
  } finally {
    os.loadavg = realLoad;
    late.previewManager = before;
  }
}

export async function runBrowser(setup: Json): Promise<Json> {
  const s = new Scripted(setup);
  const gone = new Set<number>();
  const listeners = new Map<number, () => void>();
  const newPage = (context: number) => ({
    goto: async (url: string, { timeout }: { timeout: number }) => { s.ask("goto", [context, url, timeout]); },
    screenshot: async ({ path, type, quality }: { path: string; type: string; quality?: number }) => { s.ask("screenshot", [context, path, type, quality ?? null]); },
    evaluate: async () => s.ask("innerText", [context]),
  });
  const pw = {
    webkit: {
      launch: async () => {
        s.ask("launch", []);
        const n = s.asked.get("launch")!;
        return {
          on: (_: string, listener: () => void) => { listeners.set(n, listener); },
          isConnected: () => !gone.has(n),
          newContext: async ({ viewport }: { viewport: { width: number; height: number } }) => {
            s.ask("newContext", [n, viewport.width, viewport.height]);
            const context = s.asked.get("newContext")!;
            return {
              newPage: async () => { s.ask("newPage", [context]); return newPage(context); },
              close: async () => { s.ask("closeContext", [context]); },
            };
          },
          close: async () => { gone.add(n); listeners.get(n)?.(); s.ask("close", [n]); },
        };
      },
    },
  };
  const browser = createPreviewBrowser({
    loadPlaywright: async () => { s.ask("load", []); return pw as never; },
    installEngine: async () => s.ask("install", []),
    idleMs: setup.idleMs ?? 60_000,
    settleMs: 0,
    log: (message, error) => s.log(String(message), error),
  });
  const run = async (step: Json): Promise<Json> => {
    const [name, a, b, c, d] = step;
    if (name === "shot") return browser.screenshot(a, b, { width: c, ...(d == null ? {} : { format: "jpeg" as const, quality: d }) });
    if (name === "shell") return browser.emptyAppShell(a);
    if (name === "both") return Promise.all([run(a), run(b)]);
    if (name === "close") await browser.close();
    else if (name === "crash") { gone.add(a); listeners.get(a)?.(); }
    else if (name === "wait") await new Promise((r) => setTimeout(r, a));
    else throw new Error(`unknown step ${name}`);
    return null;
  };
  for (const step of setup.steps) s.record(["done", step, await run(step), browser.lastFailure()]);
  return s.trace;
}

export async function runInstall(setup: Json): Promise<Json> {
  const s = new Scripted(setup);
  const code = await installWebkit(setup.playwright, {
    run: async (argv, timeoutMs) => s.ask("run", [argv, timeoutMs]),
    log: (message) => s.record(["log", String(message)]),
    stockTimeoutMs: 1,
    stepTimeoutMs: 2,
  }).catch(() => null);
  s.record(["done", code]);
  return s.trace;
}
