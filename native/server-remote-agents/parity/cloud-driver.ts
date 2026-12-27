/**
 * Runs the REAL Bun modules of `server/providers/claude-cloud` on the operations
 * of the parity test, one JSON per line, exactly as `src/bin/cloud_driver.rs`
 * does with the Rust library. It never reaches the network: every call goes to
 * the fake API of the test (`PARITY_API`), anything else is refused.
 */
import { createInterface } from "node:readline";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CloudApi, CloudApiError, setCloudApiBase } from "../../../server/providers/claude-cloud/api";
import { ACCOUNT_BLOCK_MS, cachedQuotaReader, createCloudAccountRotation, listSwitcherCloudAccounts, type CloudAccountRotation } from "../../../server/providers/claude-cloud/accounts";
import { createAccountLoad } from "../../../server/providers/claude-cloud/account-load";
import { cloudCapacity, cloudOffReason } from "../../../server/providers/claude-cloud/capacity";
import { chooseDirLogin, cloudConfigDirs, cloudQuotaLeft, credentialsFor, dirKeychainService, pickDirLoginAsync, readDirLoginAsync, renewedDirLogin, resolveCloudAccount, switcherAccountQuota } from "../../../server/providers/claude-cloud/creds";
import { applyEvent, isPermissionAsk, newTurnState } from "../../../server/providers/claude-cloud/events";
import { createCloudGate } from "../../../server/providers/claude-cloud/gate";
import { cloudCredentialsProbe } from "../../../server/providers/claude-cloud/keychain-boot-probe";
import { cloudCredentialsProbeAsync } from "../../../server/providers/claude-cloud/keychain-status";
import { cloudModelFor, companionSources, createCloudNodeClient, isCloudBaseUrl, resolveGithubSlug, type GitRun } from "../../../server/providers/claude-cloud/node";
import { decideCloudPermission } from "../../../server/providers/claude-cloud/permission-policy";
import { ClaudeCloudProvider } from "../../../server/providers/claude-cloud/provider";
import { watchPush, type PushWatch } from "../../../server/providers/claude-cloud/push-refusal";
import { createRepoRefusals } from "../../../server/providers/claude-cloud/repo-refusals";
import { CloudSessionRunner } from "../../../server/providers/claude-cloud/session";
import { sessionPrompt } from "../../../server/providers/claude-cloud/session-prompt";
import { createCloudSlots, isQuotaRefusal, measureCloudSlots } from "../../../server/providers/claude-cloud/slots";
import { parseBridgeRequests } from "../../../server/services/mac-bridge";
import { runGit } from "../../../server/lib/run-git";
import { getDatabase, initDatabase } from "../../../server/db";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

const API = process.env.PARITY_API!;
const ROOT = process.cwd();
const REAL = "https://api.anthropic.com";
// The Keychain code runs on every POSIX system, against the fake `security` of the test.
if (process.platform !== "win32") Object.defineProperty(process, "platform", { value: "darwin" });

const bunFetch = globalThis.fetch;
const toFake = (url: string, init?: RequestInit) => {
  if (!url.startsWith(REAL) && !url.startsWith(API)) throw new Error(`the parity test must not reach ${url}`);
  return bunFetch(url.replace(REAL, API), init);
};
globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => toFake(String(url), init)) as typeof fetch;

const logs: string[] = [];
console.warn = (...a: unknown[]) => { logs.push(a.join(" ")); };
console.log = () => {};

const failure = (err: Any) => ({ error: {
  message: err instanceof Error ? err.message : String(err),
  reason: err?.reason ?? null,
  status: err instanceof CloudApiError ? err.status : null,
  account: err?.account ?? null,
} });

/** A StreamHandler that writes down every call, with the keys of the Rust `Event`. */
function recorder() {
  const log: Any[] = [];
  const h = {
    onTextDelta: (text: string, fullText: string) => log.push({ type: "textDelta", text, fullText }),
    onThinkingDelta: (text: string) => log.push({ type: "thinkingDelta", text }),
    onToolStart: (toolCallId: string, name: string, args: unknown) => log.push({ type: "toolStart", toolCallId, name, args }),
    onToolResult: (toolCallId: string, result: string, isError?: boolean) => log.push({ type: "toolResult", toolCallId, result, isError }),
    onDone: (message: unknown) => log.push({ type: "done", message }),
    onError: (error: string) => log.push({ type: "error", error }),
    onAborted: (message?: unknown) => log.push({ type: "aborted", message }),
  } as Any;
  return { log, h };
}

/** The base of the API: the fake one (no real token), or the real one rewritten to the fake server. */
const useBase = (real: boolean) => setCloudApiBase(real ? null : `${API}/`);

const clock = { t: 0 };
let best: string | null = null;
let credsFail: string | null = null;
/** Logins of the node and API scenarios: the pin, else the best account now. */
const scriptedCreds = async (pin?: string) => {
  if (credsFail) throw new Error(credsFail);
  const who = pin ?? best ?? undefined;
  return { accessToken: `bearer-${who ?? "none"}`, orgUuid: "org", accountId: who };
};

const rotationOf = (c: Any, now: () => number, blocked: () => void) => createCloudAccountRotation({
  accounts: () => c.accounts,
  quotaOf: c.quotas ? (a) => c.quotas[a] ?? null : undefined,
  readingOf: c.readings ? (a) => c.readings[a.name] ?? null : undefined,
  refreshQuota: async (a) => { if (c.refreshed?.[a]) c.quotas[a] = c.refreshed[a]; },
  now, onBlock: blocked,
});

let runner: CloudSessionRunner;
let provider: ClaudeCloudProvider;
const chats: Any[] = [];
let node: ReturnType<typeof createCloudNodeClient>;
let rotation: CloudAccountRotation | undefined;
let notices: Any[] = [];
let ended: string[] = [];
let databaseOpen = false;

const gitOf = (rules: Any[] | undefined): GitRun | undefined => rules && (async (args, cwd) => {
  const line = args.join(" ");
  const rule = rules.find((r) => line.includes(r.match) && (r.times === undefined || r.times-- > 0));
  if (!rule) return runGit(cwd ?? process.cwd(), args, { timeoutMs: 60_000 });
  return { code: rule.code ?? 0, stdout: rule.stdout ?? "", stderr: rule.stderr ?? "" };
});

const api = () => new CloudApi(scriptedCreds, toFake as Any);

const ops: Record<string, (a: Any) => unknown> = {
  logs: () => logs.splice(0),
  env: ({ set }) => { for (const [k, v] of Object.entries(set)) { if (v === null) delete process.env[k]; else process.env[k] = v as string; } },
  clock: ({ at }) => { clock.t = at; },
  creds: (a) => { best = a.best ?? null; credsFail = a.fail ?? null; },

  // Pure functions
  applyEvents: ({ events }) => {
    const { log, h } = recorder();
    const st = newTurnState();
    const asks: Any[] = [];
    for (const ev of events) applyEvent(ev, st, h, (a) => asks.push(a));
    return { log, asks, state: { ...st, tools: [...st.tools].sort(), asked: [...st.asked].sort() } };
  },
  isPermissionAsk: ({ event }) => isPermissionAsk(event),
  decidePermission: ({ tool }) => decideCloudPermission(tool),
  watchPush: ({ events }) => {
    const run: PushWatch = { pushCalls: new Set(), pushDenied: false };
    for (const ev of events) watchPush(run, ev);
    return { calls: [...run.pushCalls].sort(), denied: run.pushDenied };
  },
  sessionPrompt: (a) => sessionPrompt(a.body, a.branch, a.revision, a.bridge),
  modelFor: ({ selection }) => cloudModelFor(selection),
  companions: ({ text, own, configured }) => companionSources(text, own, configured),
  slug: ({ origin }) => resolveGithubSlug(origin),
  bridgeRequests: ({ text }) => parseBridgeRequests(text),
  isCloudBaseUrl: ({ url }) => isCloudBaseUrl(url),
  configDirs: () => cloudConfigDirs(),
  keychainService: ({ dir }) => dirKeychainService(dir),
  capacity: ({ input }) => cloudCapacity(input),
  offReason: (a) => cloudOffReason(a),
  quotaText: ({ text }) => isQuotaRefusal(text),
  blockMs: () => ACCOUNT_BLOCK_MS,

  // Logins
  listAccounts: ({ dir }) => listSwitcherCloudAccounts(dir),
  resolveAccount: ({ wanted }) => resolveCloudAccount(wanted) ?? null,
  readDirLogin: ({ dir }) => readDirLoginAsync(dir),
  pickDirLogin: ({ dirs }) => pickDirLoginAsync(dirs),
  renewedDirLogin: ({ dir }) => renewedDirLogin(dir),
  chooseDirLogin: async ({ dirs }) => { const choice = await chooseDirLogin(dirs); return { choice, quotaLeft: cloudQuotaLeft() }; },
  credentials: ({ real, account, pin }) => { useBase(real); return credentialsFor(account ?? undefined)(pin ?? undefined).then((c) => ({ ...c, accessToken: String(c.accessToken) })); },
  accountQuota: ({ account }) => switcherAccountQuota(account),
  probe: ({ unlocked, timeoutMs }) => cloudCredentialsProbeAsync({ unlocked: () => unlocked, timeoutMs }).then((r) => ({ ...r, ...(r.skipped ? { skipped: true } : {}) })),
  bootProbe: ({ unlocked }) => cloudCredentialsProbe(() => unlocked),

  // Small state machines, driven by a script
  refusals: ({ holdMs, steps }) => {
    let t = 0;
    const r = createRepoRefusals({ now: () => t, holdMs });
    return steps.map((s: Any) => { t = s.at; return s.refuse ? (r.refuse(s.account, s.refuse), null) : s.live ? r.live(s.account, s.live) : r.ofAll(s.accounts, s.all); });
  },
  gate: async ({ quiet, reads, later, steps }) => {
    let t = 0;
    let told = 0;
    const lines: string[] = [];
    const next = (list: Any[]) => list.shift() ?? { present: false, locked: false };
    const gate = createCloudGate({
      read: () => next(reads),
      ...(later ? { readAsync: async () => { const r = next(later); if (r.error) throw new Error(r.error); return { ...r, ...(r.skipped ? { skipped: "timeout" as const } : { skipped: undefined }) }; } } : {}),
      log: (m) => lines.push(m), quiet: () => quiet, now: () => t,
    });
    gate.onEnabled(() => { told++; });
    const out: Any[] = [];
    for (const s of steps) {
      if (s.at !== undefined) t = s.at;
      if (s.do === "recheck") out.push(gate.recheck());
      if (s.do === "settled") await gate.settled();
      out.push([gate.enabled(), told]);
    }
    return { out, lines };
  },
  slots: async ({ everyMs, holdMs, measures, steps }) => {
    let t = 1_000;
    const s = createCloudSlots({
      now: () => t, everyMs, holdMs,
      measure: async () => {
        const m = measures.shift();
        if (!m) return null;
        if (m.fail) throw new Error(m.fail);
        const refusalError = m.refusal && (m.refusal.status ? new CloudApiError(m.refusal.status, m.refusal.message) : new Error(m.refusal.message));
        return { accepted: m.accepted, refusal: m.refusal?.message ?? null, refusalError };
      },
    });
    const out: Any[] = [];
    for (const step of steps) {
      if (step.at !== undefined) t = step.at;
      if (step.measure) await Promise.all(Array.from({ length: step.measure }, () => s.measureIfDue()));
      if (step.refuse) s.quotaRefused(step.refuse);
      out.push({ ...s.snapshot(), now: s.slots(), left: measures.length });
    }
    return out;
  },
  rotation: async ({ config, steps }) => {
    let t = 1_000;
    let told = 0;
    const r = rotationOf(config, () => t, () => { told++; });
    const out: Any[] = [];
    for (const s of steps) {
      if (s.at !== undefined) t = s.at;
      if (s.quotas) config.quotas = s.quotas;
      if (s.refresh) await r.refresh();
      if (s.block) r.block(s.block, s.kind, s.why, s.until);
      out.push({ order: r.order(), rows: r.rows((a) => a.length), told });
    }
    return out;
  },
  load: ({ persisted, runs, now, steps }) => {
    const load = createAccountLoad({ now: () => now, persisted: () => persisted, runs: new Map(Object.entries(runs)) as Any });
    const held: Array<() => void> = [];
    return steps.map((s: Any) => { if (s.reserve) held.push(load.reserve(s.reserve)); if (s.release) held.shift()?.(); return load.of(s.of); });
  },
  cachedQuota: async ({ ttlMs, reads, steps }) => {
    let t = 0;
    const read = cachedQuotaReader(async () => { const r = reads.shift(); if (r === "fail") throw new Error("no"); return r ?? null; }, { ttlMs, now: () => t });
    const out: Any[] = [];
    for (const s of steps) {
      if (s.at !== undefined) t = s.at;
      if (s.refresh) await read.refresh(s.refresh);
      out.push(read(s.get));
      await read.refresh(s.get);
    }
    return { out, left: reads.length };
  },

  // The client, the runner, the chat provider
  api: async ({ real, method, args }) => {
    useBase(real);
    const c = api() as Any;
    return (await c[method](...args.map((x: Any) => x ?? undefined))) ?? null;
  },
  measureSlots: async ({ real, repo, max }) => {
    useBase(real);
    const r = await measureCloudSlots(api(), repo, max);
    return { accepted: r.accepted, refusal: r.refusal };
  },
  turn: async ({ fresh, real, key, message, options, abortAfterMs, verdict }) => {
    useBase(real);
    if (fresh) runner = new CloudSessionRunner(api());
    const { log, h } = recorder();
    const ctrl = new AbortController();
    if (abortAfterMs !== undefined) setTimeout(() => ctrl.abort(), abortAfterMs);
    const asked: Any[] = [];
    const onPermission = verdict ? async (a: Any) => { asked.push(a); return verdict; } : undefined;
    const result = await runner.sendTurn(key, message, h, { ...options, signal: ctrl.signal, onPermission }).catch(failure);
    return { result, log, asked };
  },
  "provider.open": ({ real, model, account }) => { useBase(real); provider = new ClaudeCloudProvider({ type: "claude-cloud", model, account }); },
  "provider.workspace": ({ key, path }) => {
    if (!databaseOpen) { initDatabase(join(import.meta.dir, "../../.."), join(ROOT, "state")); databaseOpen = true; }
    getDatabase().prepare("INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(key, key, key, key, path, new Date().toISOString(), new Date().toISOString());
  },
  "provider.info": () => ({ name: provider.name, capabilities: [...provider.capabilities], connected: provider.connected }),
  "provider.start": () => provider.start(),
  "provider.stop": () => provider.stop(),
  "provider.send": async ({ chat, key, message, model }) => {
    const { log, h } = recorder();
    chats[chat] = log;
    const r = await provider.sendChat(key, message, h, { model });
    return { sent: typeof r.runId === "string" };
  },
  "provider.wait": async ({ chat, ends }) => {
    const over = () => chats[chat].filter((e: Any) => ["done", "error", "aborted"].includes(e.type)).length >= ends;
    for (let i = 0; i < 2_000 && !over(); i++) await Bun.sleep(5);
    return chats[chat];
  },
  "provider.abort": ({ key }) => provider.abort(key),
  "provider.diagnose": () => provider.diagnose(),
  "provider.complete": () => provider.complete([]),

  // The node of the remote lane
  "node.open": (c) => {
    useBase(c.real);
    notices = [];
    ended = [];
    rotation = c.rotation && rotationOf(c.rotation, () => clock.t, () => {});
    const shot = join(ROOT, "shot.png");
    node = createCloudNodeClient({
      api: api(),
      repoPathOfTask: () => c.checkout ?? null,
      git: gitOf(c.git), now: () => clock.t, stallMs: c.stallMs, statePath: c.statePath,
      notify: (n) => notices.push(n),
      repoRefusalMs: c.repoRefusalMs, slotsEveryMs: c.slotsEveryMs, slotsHoldMs: c.slotsHoldMs,
      rotation,
      chooseAccounts: c.choose && ((_t, accounts, loadOf) => accounts.filter((a) => loadOf(a).live < c.choose)),
      waitReason: c.waitReason && ((slug) => `${c.waitReason} ${slug}`),
      bridge: c.bridge && {
        launch: () => ({ section: "## Bridge", notes: ["read one file"] }),
        act: async (_task, req) => {
          if (req.token !== "good") return { status: 401, note: "wrong token" };
          mkdirSync(dirname(shot), { recursive: true });
          writeFileSync(shot, "PNGDATA");
          return { status: 200, media: shot, note: `shot of ${req.url}` };
        },
        ownsMedia: (p) => p === shot,
        end: (t) => ended.push(t),
      },
    });
  },
  "node.createRun": (a) => node.createRun({ body: a.body }).then((r) => r.runId),
  "node.readRun": ({ runId }) => node.readRun({ runId }),
  "node.cancelRun": ({ runId }) => node.cancelRun({ runId }),
  "node.fetchBundle": async ({ runId }) => { const b = await node.fetchBundle({ runId }); return b.empty ? { empty: true } : { empty: false, bytes: Buffer.from(b.bytes).toString("base64") }; },
  "node.fetchMedia": async ({ path }) => { const b = await node.fetchMedia({ path }); return b && Buffer.from(b).toString(); },
  "node.probe": ({ everyMs }) => node.probeEnvironment(everyMs),
  "node.noteRepo": ({ slug }) => node.noteRepo(slug),
  "node.measure": () => node.slots.measureIfDue(),
  "node.blockWeek": ({ account, why, until }) => node.blockAccountForWeek(account, why, until),
  "node.state": ({ accounts, slug }) => ({
    environment: node.environmentReady(), live: node.liveCount(), slots: node.slots.snapshot(),
    refusal: node.repoRefusal(slug), notices, ended, order: rotation?.order() ?? null,
    accounts: accounts.map((a: string) => [a, node.liveCountOf(a), node.loadOf(a), node.repoRefusedUntil(a, slug)]),
  }),
};

process.stdout.write("ready\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { op, args } = JSON.parse(line);
  let answer: unknown;
  try { answer = { ok: (await ops[op]!(args ?? {})) ?? null }; } catch (err) { answer = failure(err); }
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}).on("close", () => process.exit(0));
