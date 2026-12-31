/** The Bun ACP provider behind the operations of `src/bin/acp_driver.rs`, one JSON line each. */
import { join } from "node:path";
import { getDatabase, initDatabase } from "../../../scripts/lib/db/db";
import { engineCommandsFor } from "../../../server/lib/slash-command-source";
import { AcpProvider } from "../../../server/providers/acp";
import { KNOWN_ACP_AGENTS, mergeAcpAgents, parseAcpAgentsEnv } from "../../../server/providers/acp/agents";
import { currentModelFrom, modelIsKnown, parseModelOptions } from "../../../server/providers/acp/config-options";
import { buildDiagnostic, type DiagnosticInput } from "../../../server/providers/acp/diagnostic";
import { findOption, flattenMessages } from "../../../server/providers/acp/helpers";
import { JsonRpcPeer, JsonRpcRemoteError } from "../../../server/providers/acp/jsonrpc";
import { forgetProviderSession, readProviderSession, sessionMatchesCwd, writeProviderSession } from "../../../server/providers/acp/session-store";
import { contentText, newTranslateState, translateSessionUpdate } from "../../../server/providers/acp/translate";
import { onLines } from "./acp-agent";
import type { StreamHandler } from "../../../server/providers/types";

/* eslint-disable @typescript-eslint/no-explicit-any -- the operations are loose JSON, as on the Rust side */
type Json = any;

const say = (message: Json) => process.stdout.write(`${JSON.stringify(message)}\n`);
console.log = console.info = () => {}; // stdout is the channel to the test
console.warn = (message: unknown) => say({ warn: String(message) });

initDatabase(join(import.meta.dir, "../../.."), process.env.ACP_PARITY_DATA!);

// The waits of the provider are constants in Bun and a parameter in Rust.
let waits = new Map<number, number>();
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) =>
  realSetTimeout(fn, waits.get(ms ?? 0) ?? ms, ...rest as [])) as typeof setTimeout;

function recorder(turn: string): StreamHandler {
  const emit = (type: string, rest: Json = {}) => say({ turn, event: { type, ...rest } });
  return {
    onTextDelta: (text, fullText) => emit("textDelta", { text, fullText }),
    onThinkingStart: () => emit("thinkingStart"),
    onThinkingDelta: (text) => emit("thinkingDelta", { text }),
    onThinkingEnd: () => emit("thinkingEnd"),
    onToolStart: (toolCallId, name, args) => emit("toolStart", { toolCallId, name, args }),
    onToolUpdate: (toolCallId, partialResult) => emit("toolUpdate", { toolCallId, partialResult }),
    onToolArgsUpdate: (toolCallId, args, update) => emit("toolArgsUpdate", { toolCallId, args, update }),
    onToolResult: (toolCallId, result, isError) => emit("toolResult", { toolCallId, result, isError }),
    onContextSize: (tokens, model, windowTokens) => emit("contextSize", { tokens, model, windowTokens }),
    onPlan: (steps) => emit("plan", { steps }),
    onDone: (message) => emit("done", { message }),
    onError: (error) => emit("error", { error }),
    onAborted: (message) => emit("aborted", { message }),
  };
}

async function parseVersionOf(output: string): Promise<string | null> {
  // `parseVersion` is private: it is read through a program that prints `output`.
  const { probeBinaryPath } = await import("../../../server/utils/executable");
  const { chmodSync, writeFileSync } = await import("node:fs");
  const script = join(process.env.ACP_PARITY_DATA!, `version-${Bun.hash(output)}.sh`);
  writeFileSync(`${script}.txt`, output);
  writeFileSync(script, `#!/bin/sh\nexec cat '${script}.txt'\n`);
  chmodSync(script, 0o755);
  return (await probeBinaryPath(script)).version ?? null;
}

async function pure(name: string, args: Json[]): Promise<Json> {
  switch (name) {
    case "translateSessionUpdate": {
      const state = newTranslateState();
      return args[0].map((update: Json) => translateSessionUpdate(update, state));
    }
    case "contentText": return contentText(args[0]);
    case "parseAcpAgentsEnv": return parseAcpAgentsEnv(args[0] ?? undefined);
    case "mergeAcpAgents": return mergeAcpAgents(KNOWN_ACP_AGENTS, parseAcpAgentsEnv(args[0] ?? undefined).agents);
    case "parseModelOptions": return parseModelOptions(args[0] ?? undefined);
    case "currentModelFrom": return currentModelFrom(args[0] ?? undefined);
    case "modelIsKnown": return modelIsKnown(args[0], args[1]);
    case "findOption": return findOption(args[0], args[1]) ?? null;
    case "flattenMessages": return flattenMessages(args[0]);
    case "sessionMatchesCwd": return sessionMatchesCwd({ providerSessionId: "s", cwd: args[0] }, args[1]);
    case "buildDiagnostic": return buildDiagnostic(args[0] as DiagnosticInput);
    case "json": {
      let value: unknown;
      try { value = JSON.parse(args[0]); } catch { return null; }
      return [JSON.stringify(value), String(value)];
    }
    case "parseVersion": return parseVersionOf(args[0]);
    // The Rust statements, given back by the test, against the Bun functions on the same table.
    case "sql": {
      const [read, write, forget] = args as string[];
      const db = getDatabase();
      const viaRust = (key: string) => {
        const row = db.query(read!).values("sql", key)[0];
        return row ? { providerSessionId: row[0], cwd: row[1] } : null;
      };
      const seen: Json[] = [];
      const look = (key: string) => seen.push([readProviderSession(db, "sql", key), viaRust(key)]);
      writeProviderSession(db, "sql", "bun", "one", "/a");
      db.query(write!).run("sql", "rust", "one", "/a", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
      look("bun"); look("rust");
      db.query(write!).run("sql", "bun", "two", null, "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z");
      writeProviderSession(db, "sql", "rust", "two", null);
      look("bun"); look("rust");
      db.query(forget!).run("sql", "bun");
      forgetProviderSession(db, "sql", "rust");
      look("bun"); look("rust");
      return seen;
    }
    default: return { unknown: name };
  }
}

async function playPeer(steps: Json[]): Promise<Json> {
  const log: Json[] = [];
  const peer = new JsonRpcPeer({
    write: (line) => {
      log.push(["write", JSON.parse(line)]);
      if (line.includes("unwritable")) throw new Error("boom");
    },
    onTransportError: (message, raw) => log.push(["transport", [message, raw ?? null]]),
  });
  peer.onNotification("note", (params) => { log.push(["notified", params]); });
  peer.onNotification("throw", () => { throw new Error("boom"); });
  peer.onRequest("echo", (params) => params);
  peer.onRequest("fail", () => { throw new Error("boom"); });
  for (const [kind, text, params] of steps) {
    if (kind === "feed") peer.feed(text);
    if (kind === "notify") peer.notify(text, params);
    if (kind === "close") peer.close(text);
    if (kind === "request") {
      peer.request(text, params).then(
        (value) => log.push(["settled", [text, "ok", value ?? null]]),
        (error) => log.push(["settled", error instanceof JsonRpcRemoteError
          ? [text, "remote", error.code, error.message, error.data ?? null] : [text, "local", error.message]]),
      );
    }
    await Bun.sleep(5);
    log.push(["state", [peer.isClosed, peer.inFlight]]);
  }
  return log;
}

let provider: AcpProvider;

function handle(op: Json): Json {
  switch (op.op) {
    case "new": {
      const l = op.limits ?? {};
      waits = new Map([[30 * 60_000, l.prompt], [60_000, l.previousPrompt], [10_000, l.setOption], [3_000, l.killGrace],
        [3_500, l.killGrace === undefined ? undefined : l.killGrace + 500]].filter(([, ms]) => ms !== undefined) as [number, number][]);
      provider = new AcpProvider({ type: "acp", ...op.config });
      return null;
    }
    case "topic": {
      const now = new Date().toISOString();
      getDatabase().prepare("INSERT INTO topics (id, name, slug, session_key, project_path, effort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(op.key, op.key, op.key, op.key, op.workspace ?? null, op.effort ?? null, now, now);
      return null;
    }
    case "remember": writeProviderSession(getDatabase(), op.name, op.key, op.session, op.cwd ?? null); return null;
    case "remembered": return readProviderSession(getDatabase(), op.name, op.key);
    case "commands": return engineCommandsFor({ sessionKey: op.key, provider: op.name })?.commands ?? null;
    case "pure": return pure(op.name, op.args);
    case "peer": return playPeer(op.steps);
    case "start": provider.start(); return null;
    case "stop": return provider.stop().then(() => null);
    case "send": return provider.sendChat(op.key, op.text, recorder(op.turn), { model: op.model });
    case "complete": return provider.complete(op.messages, { model: op.model });
    case "abort": return provider.abort(op.key, undefined, op.reason).then(() => null);
    case "reset": return provider.resetSession(op.key).then(() => null);
    case "state": return Promise.all([provider.hasPendingSend(op.key), provider.listModels()]).then(([pending, models]) => ({
      name: provider.name, capabilities: [...provider.capabilities], connected: provider.connected,
      owns: provider.ownsSession(op.key), pending, alive: provider.isTurnProcessAlive(op.key), models, defaultModel: provider.defaultModel(),
    }));
    case "diagnose": return provider.diagnose();
    default: return { unknown: op.op };
  }
}

process.stdin.on("end", () => process.exit(0));
onLines(process.stdin, (line) => {
  const op = JSON.parse(line);
  Promise.resolve().then(() => handle(op)).then(
    (ok) => say({ id: op.id, ok }),
    (error) => say({ id: op.id, err: error instanceof Error ? error.message : String(error) }),
  );
});
