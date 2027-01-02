/**
 * Measurement preload for the Rust port map (`openspec/changes/server-on-rust/`).
 *
 * Loaded with `bun --preload scripts/rust-port/probe.ts server.ts` (or through
 * BUN_OPTIONS). It wraps the places where the server spends time, with no edit
 * to the server: the HTTP listener (routes, WebSocket frames both ways),
 * `bun:sqlite` (statements per table) and `setInterval` (scheduled work).
 * Counters are written to `$TOPICS_PROBE_OUT` every second and at exit.
 *
 * It does nothing unless TOPICS_PROBE_OUT is set and the entry point is
 * `server.ts`, so children that inherit the environment stay untouched.
 */
import { Database } from "bun:sqlite";
import { heapStats } from "bun:jsc";
import { writeFileSync, renameSync } from "node:fs";
import { relative, resolve } from "node:path";
import { normalizePath, tableAccess } from "./shapes";

const OUT = process.env.TOPICS_PROBE_OUT;
const ROOT = resolve(import.meta.dir, "../..");

interface Cell { n: number; ms: number; bytes: number }
type Bucket = Record<string, Cell>;

const http: Bucket = {};
const wsOut: Bucket = {};
const wsIn: Bucket = {};
const sql: Bucket = {};
const timers: Bucket = {};

function add(bucket: Bucket, key: string, ms: number, bytes: number): void {
  const cell = (bucket[key] ??= { n: 0, ms: 0, bytes: 0 });
  cell.n += 1;
  cell.ms += ms;
  cell.bytes += bytes;
}

const sizeOf = (data: unknown): number =>
  typeof data === "string" ? Buffer.byteLength(data) : (data as ArrayBufferView | undefined)?.byteLength ?? 0;

/** The `type` of a JSON frame, read without parsing a frame that can be megabytes. */
function frameType(data: unknown): string {
  if (typeof data !== "string") return "(binary)";
  const found = /"type"\s*:\s*"([^"]{1,60})"/.exec(data.slice(0, 400));
  return found?.[1] ?? "(untyped)";
}

const socketKind = (ws: any): string =>
  ws.data?.terminalId ? "terminal" : ws.data?.browserContextId ? "browser" : ws.data?.voiceBridge ? "voice" : "app";

function instrumentServe(): void {
  const serve = Bun.serve.bind(Bun);
  const wrapped = new WeakSet<object>();
  const wrapSocket = (ws: any): void => {
    if (wrapped.has(ws)) return;
    wrapped.add(ws);
    for (const method of ["send", "sendText", "sendBinary"] as const) {
      const real = ws[method]?.bind(ws);
      if (!real) continue;
      ws[method] = (data: unknown, ...rest: unknown[]) => {
        add(wsOut, `${socketKind(ws)} ${frameType(data)}`, 0, sizeOf(data));
        return real(data, ...rest);
      };
    }
  };
  (Bun as any).serve = (options: any) => {
    const next = { ...options };
    if (options.fetch) {
      next.fetch = async function (this: unknown, req: Request, srv: unknown) {
        const t0 = performance.now();
        const res = await options.fetch.call(this, req, srv);
        const path = new URL(req.url).pathname;
        const key = `${req.method} ${normalizePath(path)}`;
        if (!res) {
          add(http, `${key} (upgrade)`, performance.now() - t0, 0);
          return res;
        }
        let bytes = 0;
        // Streams (SSE) are never cloned: reading a copy would hold the response open.
        if ((res.headers.get("content-type") ?? "").includes("application/json")) {
          bytes = (await res.clone().arrayBuffer()).byteLength;
        }
        add(http, key, performance.now() - t0, bytes);
        return res;
      };
    }
    if (options.websocket) {
      const w = options.websocket;
      next.websocket = {
        ...w,
        open(ws: any) { wrapSocket(ws); return w.open?.(ws); },
        message(ws: any, message: unknown) {
          const t0 = performance.now();
          const out = w.message?.(ws, message);
          add(wsIn, `${socketKind(ws)} ${frameType(message)}`, performance.now() - t0, sizeOf(message));
          return out;
        },
      };
    }
    return serve(next);
  };
}

function instrumentSqlite(): void {
  const proto = Database.prototype as any;
  const seen = new WeakSet<object>();
  const record = (text: string, ms: number): void => {
    for (const { table, write } of tableAccess(text)) add(sql, `${write ? "write" : "read"} ${table}`, ms, 0);
  };
  const wrapStatement = (statement: any, text: string): any => {
    if (seen.has(statement)) return statement;
    seen.add(statement);
    for (const method of ["all", "get", "run", "values"]) {
      const real = statement[method].bind(statement);
      statement[method] = (...args: unknown[]) => {
        const t0 = performance.now();
        try { return real(...args); }
        finally { record(text, performance.now() - t0); }
      };
    }
    return statement;
  };
  for (const method of ["query", "prepare"]) {
    const real = proto[method];
    proto[method] = function (this: unknown, text: string, ...rest: unknown[]) {
      return wrapStatement(real.call(this, text, ...rest), text);
    };
  }
  for (const method of ["run", "exec"]) {
    const real = proto[method];
    proto[method] = function (this: unknown, text: string, ...rest: unknown[]) {
      const t0 = performance.now();
      try { return real.call(this, text, ...rest); }
      finally { record(text, performance.now() - t0); }
    };
  }
}

function instrumentTimers(): void {
  const real = globalThis.setInterval;
  (globalThis as any).setInterval = (fn: (...a: unknown[]) => unknown, every?: number, ...args: unknown[]) => {
    const frame = (new Error().stack ?? "").split("\n").slice(2)
      .find((line) => line.includes(ROOT) && !line.includes("scripts/rust-port/") && !line.includes("node_modules"));
    const at = /\(?([^()\s]+):(\d+):\d+\)?$/.exec(frame?.trim() ?? "");
    const key = `${at ? `${relative(ROOT, at[1]!)}:${at[2]}` : "(dependency)"} every ${every ?? 0}ms`;
    return real(() => {
      const t0 = performance.now();
      try { return fn(...args); }
      finally { add(timers, key, performance.now() - t0, 0); }
    }, every);
  };
}

function snapshot(): void {
  if (!OUT) return;
  const heap = heapStats();
  const memory = process.memoryUsage();
  writeFileSync(`${OUT}.tmp`, JSON.stringify({
    at: Date.now(),
    pid: process.pid,
    memory: { rss: memory.rss, jsHeap: heap.heapSize, jsHeapCapacity: heap.heapCapacity, extraMemory: heap.extraMemorySize, objects: heap.objectCount },
    cpu: process.cpuUsage(),
    http, wsOut, wsIn, sql, timers,
  }));
  renameSync(`${OUT}.tmp`, OUT);
}

if (OUT && /(^|[\\/])server\.ts$/.test(Bun.main)) {
  instrumentServe();
  instrumentSqlite();
  const realInterval = globalThis.setInterval;
  instrumentTimers();
  realInterval(snapshot, 1000).unref();
  process.on("exit", snapshot);
}
