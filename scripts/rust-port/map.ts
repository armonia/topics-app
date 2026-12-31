#!/usr/bin/env bun
/**
 * The map of the server, for the Rust port: modules, HTTP routes, WebSocket
 * frames, scheduled work and table access, joined with the measured weights of
 * `load.ts`, one row per slice of `slices.ts`.
 *
 *   bun run scripts/rust-port/map.ts           # writes map.md and map.json
 *   bun run scripts/rust-port/map.ts --check   # exit 1 if a router is in no slice
 *
 * Everything is read from the sources and from `measured.json`, so the map is
 * regenerated, never edited by hand.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { API_ROUTER_ORDER } from "../../server/route-table";
import { claimMatches, type Claim } from "../check-route-shadowing";
import { SLICES } from "./slices";
import { tableAccess } from "./shapes";

const ROOT = resolve(import.meta.dir, "../..");
const DIR = join(ROOT, "openspec/changes/server-on-rust");

const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const sources = git("ls-files", "server", "shared", "server.ts").split("\n")
  .filter((f) => /\.(ts|mjs)$/.test(f) && !/(\.test\.|\.fixture\.|-harness\.|-test-support\.|test-support\.|migrations-embedded)/.test(f));
const text = new Map(sources.map((f) => [f, readFileSync(join(ROOT, f), "utf8")]));
const lineCount = (file: string) => text.get(file)!.split("\n").length - 1;

// --- routes -----------------------------------------------------------------

const claims: Claim[] = execFileSync("bun", ["run", "scripts/check-route-shadowing.ts", "--all"], { cwd: ROOT, encoding: "utf8" })
  .split("\n").flatMap((line) => {
    const found = /^claim\s+(\w+) (\S+):(\d+) (\S+) (exact|pattern|prefix|regex) (.+)$/.exec(line);
    if (!found) return [];
    const [, router, file, at, methods, kind, value] = found;
    return [{ router: router!, file: file!, line: Number(at), methods: methods === "ANY" ? null : methods!.split("|"), kind: kind as Claim["kind"], value: value! }];
  });
if (claims.length < 400) throw new Error(`only ${claims.length} route claims read: the output of check-route-shadowing changed`);

const sliceOfRouter = new Map<string, string>();
const problems: string[] = [];
for (const slice of SLICES) for (const router of slice.routers) {
  if (sliceOfRouter.has(router)) problems.push(`${router} is in ${sliceOfRouter.get(router)} and ${slice.id}`);
  sliceOfRouter.set(router, slice.id);
}
for (const router of API_ROUTER_ORDER) if (!sliceOfRouter.has(router)) problems.push(`${router} is in no slice`);
for (const router of sliceOfRouter.keys()) if (!(API_ROUTER_ORDER as readonly string[]).includes(router)) problems.push(`${router} is not a router`);
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
if (process.argv.includes("--check")) process.exit(0);

// --- modules: which slice owns each file ------------------------------------

function importsOf(file: string): string[] {
  const out: string[] = [];
  for (const found of text.get(file)!.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/gm)) {
    const base = relative(ROOT, resolve(ROOT, dirname(file), found[1] ?? found[2]!));
    const hit = [base, `${base}.ts`, `${base}/index.ts`].find((candidate) => text.has(candidate));
    if (hit) out.push(hit);
  }
  return out;
}

const owner = new Map<string, string>();
// Explicit module prefixes first (the longest wins), then the routers' own files.
const prefixes = SLICES.flatMap((s) => s.modules.map((prefix) => ({ prefix, id: s.id }))).sort((a, b) => b.prefix.length - a.prefix.length);
for (const file of sources) {
  const hit = prefixes.find((p) => file.startsWith(p.prefix));
  if (hit) owner.set(file, hit.id);
}
for (const claim of claims) if (!owner.has(claim.file)) owner.set(claim.file, sliceOfRouter.get(claim.router)!);

// What only one slice reaches goes with it; what two or more reach is shared core, ported with the first that needs it.
const reachedBy = new Map<string, Set<string>>();
for (const [root, id] of owner) {
  const queue = [root];
  const seen = new Set(queue);
  while (queue.length) {
    for (const next of importsOf(queue.pop()!)) {
      if (seen.has(next) || owner.has(next)) continue;
      seen.add(next);
      queue.push(next);
      (reachedBy.get(next) ?? reachedBy.set(next, new Set()).get(next)!).add(id);
    }
  }
}
for (const file of sources) {
  if (owner.has(file)) continue;
  const ids = reachedBy.get(file);
  owner.set(file, ids?.size === 1 ? [...ids][0]! : "core");
}

// --- tables -------------------------------------------------------------------

const tables = new Set<string>();
for (const file of git("ls-files", "runtime/db/migrations").split("\n").filter((f) => f.endsWith(".sql"))) {
  for (const found of readFileSync(join(ROOT, file), "utf8").matchAll(/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([a-z_][a-z0-9_]*)/gi)) {
    const name = found[1]!.toLowerCase();
    // Rebuild tables of a migration (`x_new`, `x_old`) are not tables of the schema.
    if (!/_(new|old|tmp|backup|v\d+)$/.test(name)) tables.add(name);
  }
}

const writers = new Map<string, Set<string>>();
const readers = new Map<string, Set<string>>();
for (const file of sources) {
  if (file.startsWith("server/db/")) continue;
  // Comments out: a sentence with "update the row" is not a statement.
  const code = text.get(file)!.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const { table, write } of tableAccess(code)) {
    if (!tables.has(table)) continue;
    const bucket = write ? writers : readers;
    (bucket.get(table) ?? bucket.set(table, new Set()).get(table)!).add(file);
  }
}

// --- WebSocket frames and scheduled work --------------------------------------

const frames = new Map<string, Set<string>>();
for (const file of sources) {
  for (const found of text.get(file)!.matchAll(/(?:broadcast\w*|send\w*(?:Message|Frame)?|emit\w*)\(\s*(?:[\w.]+\s*,\s*){0,2}(?:JSON\.stringify\()?\{\s*type:\s*["']([a-z][\w:.\-]*)["']/g)) {
    (frames.get(found[1]!) ?? frames.set(found[1]!, new Set()).get(found[1]!)!).add(file);
  }
}

const scheduled = sources.flatMap((file) => text.get(file)!.split("\n").flatMap((line, i) =>
  /(^|[^\w.])setInterval\(/.test(line) && !/^\s*(\*|\/\/)/.test(line) ? [{ file, line: i + 1, slice: owner.get(file)! }] : []));

// --- measured -----------------------------------------------------------------

const measuredFile = join(DIR, "measured.json");
const measured: any = existsSync(measuredFile) ? JSON.parse(readFileSync(measuredFile, "utf8")) : null;

interface Weight { n: number; ms: number; bytes: number }
const perRoute = new Map<string, Weight>();
for (const phase of measured?.phases ?? []) {
  for (const [key, cell] of Object.entries<Weight>(phase.http)) {
    const sum = perRoute.get(key) ?? { n: 0, ms: 0, bytes: 0 };
    perRoute.set(key, { n: sum.n + cell.n, ms: sum.ms + cell.ms, bytes: sum.bytes + cell.bytes });
  }
}

/** Routes matched through a helper function, which the extractor cannot read. */
const UNREAD_ROUTES: [string, string][] = [["/api/history/", "topicsRouter"], ["/api/usage/weekly-budgets", "usageRouter"]];

/** The slice that answers a measured `METHOD /path`, by the first claim in router order that matches. */
function sliceOfRequest(key: string): string {
  const [method, path] = key.split(" ") as [string, string];
  if (!path.startsWith("/api/")) return "S1";
  const sample = path.replace(/:id/g, "0");
  for (const router of API_ROUTER_ORDER) {
    if (claims.some((c) => c.router === router && (!c.methods || c.methods.includes(method)) && claimMatches(c, sample))) return sliceOfRouter.get(router)!;
  }
  const unread = UNREAD_ROUTES.find(([prefix]) => path.startsWith(prefix));
  if (unread) return sliceOfRouter.get(unread[1])!;
  throw new Error(`measured route ${key} belongs to no router: add it to UNREAD_ROUTES`);
}

// A route is under contract when a recorded case of `tests/contract` answers from it.
const goldenDir = join(ROOT, "tests/contract/golden");
const goldenFiles = [...["golden.json", "golden-files.json"].map((name) => join(ROOT, "tests/contract", name)), ...(existsSync(goldenDir) ? readdirSync(goldenDir).sort().map((f) => join(goldenDir, f)) : [])];
const underContract = new Set<Claim>();
for (const goldenFile of goldenFiles.filter((f) => existsSync(f))) {
  for (const { request } of Object.values<{ request: string }>(JSON.parse(readFileSync(goldenFile, "utf8")))) {
    const [method, path] = request.split(" ") as [string, string];
    for (const router of API_ROUTER_ORDER) {
      // Every rule of the answering router that takes this request: a guard on a prefix comes before the
      // route it protects, and counting the first match alone left 36 recorded routes out of the column.
      const taken = claims.filter((c) => c.router === router && (!c.methods || c.methods.includes(method)) && claimMatches(c, path));
      if (taken.length) { for (const c of taken) underContract.add(c); break; }
    }
  }
}

const tablesOfSlice = (id: string) => [...writers].filter(([, files]) => [...files].some((f) => owner.get(f) === id)).map(([table]) => table).sort();

const rows = [...SLICES.map((s) => ({ id: s.id, title: s.title })), { id: "core", title: "Shared by two or more slices" }].map(({ id, title }) => {
  const files = sources.filter((f) => owner.get(f) === id);
  const routes = claims.filter((c) => sliceOfRouter.get(c.router) === id);
  const hit = [...perRoute].filter(([key]) => sliceOfRequest(key) === id);
  let cpuMs = 0;
  for (const [file, ms] of Object.entries<number>(measured?.cpuProfile.byFile ?? {})) if (owner.get(file) === id) cpuMs += ms;
  const written = tablesOfSlice(id);
  const contested = written.filter((table) => new Set([...writers.get(table)!].map((f) => owner.get(f))).size > 1);
  return {
    id, title,
    files: files.length,
    lines: files.reduce((sum, f) => sum + lineCount(f), 0),
    routes: routes.length,
    contracted: routes.filter((c) => underContract.has(c)).length,
    scheduled: scheduled.filter((s) => s.slice === id).length,
    tablesWritten: written.length,
    contestedTables: contested,
    requests: hit.reduce((sum, [, w]) => sum + w.n, 0),
    handlerMs: Math.round(hit.reduce((sum, [, w]) => sum + w.ms, 0)),
    jsonKb: Math.round(hit.reduce((sum, [, w]) => sum + w.bytes, 0) / 1024),
    cpuMs: Math.round(cpuMs),
  };
});

// --- output -------------------------------------------------------------------

const list = (set: Set<string>) => [...set].sort();
writeFileSync(join(DIR, "map.json"), `${JSON.stringify({
  slices: rows,
  modules: Object.fromEntries(sources.map((f) => [f, { slice: owner.get(f), lines: lineCount(f) }])),
  routes: claims.map((c) => ({ contract: underContract.has(c), router: c.router, slice: sliceOfRouter.get(c.router), methods: c.methods, kind: c.kind, path: c.value, at: `${c.file}:${c.line}` })),
  frames: Object.fromEntries([...frames].sort().map(([type, files]) => [type, list(files)])),
  scheduled,
  tables: Object.fromEntries([...tables].sort().map((t) => [t, { writers: list(writers.get(t) ?? new Set()), readers: list(readers.get(t) ?? new Set()) }])),
}, null, 1)}\n`);

const table = (head: string[], body: (string | number)[][]) =>
  [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...body.map((r) => `| ${r.join(" | ")} |`)].join("\n");
const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
const top = <T,>(entries: T[], by: (e: T) => number, n: number) => [...entries].sort((a, b) => by(b) - by(a)).slice(0, n);
const phaseSum = (pick: (phase: any) => Record<string, Weight>) => {
  const sum = new Map<string, Weight>();
  for (const phase of measured?.phases ?? []) for (const [key, c] of Object.entries(pick(phase))) {
    const s = sum.get(key) ?? { n: 0, ms: 0, bytes: 0 };
    sum.set(key, { n: s.n + c.n, ms: s.ms + c.ms, bytes: s.bytes + c.bytes });
  }
  return [...sum];
};
const timerSlice = (key: string) => owner.get(key.split(":")[0]!) ?? "-";

const md = `# The server, mapped

Generated by \`bun run scripts/rust-port/map.ts\`. Do not edit by hand.
Full lists (every file, route, frame, table, timer): \`map.json\`.

Sources: ${sources.length} files, ${sources.reduce((s, f) => s + lineCount(f), 0)} lines. Routes: ${claims.length} claims in ${API_ROUTER_ORDER.length} routers.
Tables: ${tables.size}. WebSocket frame types sent: ${frames.size}. \`setInterval\` sites: ${scheduled.length}.

## Slices

${table(["slice", "what", "files", "lines", "routes", "under contract", "timers", "tables written", "of which also written elsewhere", "requests", "handler ms", "JSON KB", "CPU ms"],
  rows.map((r) => [r.id, r.title, r.files, r.lines, r.routes, r.contracted, r.scheduled, r.tablesWritten, r.contestedTables.length, r.requests, r.handlerMs, r.jsonKb, r.cpuMs]))}
${measured ? `
## Measured load (${measured.runtime}, ${measured.measuredAt.slice(0, 10)})

Synthetic corpus: ${JSON.stringify(measured.corpus)}. One real client in Chromium.
It is NOT the traffic of the live server, which was not touched.

### Processes, by phase

${table(["phase", "s", "process", "PSS MB", "CPU % of a core"], measured.phases.flatMap((p: any) =>
  p.processes.filter((x: any) => x.pssMb >= 5).map((x: any) => [p.name, p.seconds, x.name, x.pssMb, x.cpuPercent])))}

### Server memory at the end of each phase

${table(["phase", "RSS MB", "JS heap MB", "buffers outside the heap MB", "objects"], measured.phases.map((p: any) =>
  [p.name, mb(p.memory.rss), mb(p.memory.jsHeap), mb(p.memory.extraMemory), p.memory.objects]))}

### HTTP routes, by total handler time

${table(["route", "slice", "requests", "handler ms", "ms each", "JSON KB"], top(phaseSum((p) => p.http), ([, w]) => w.ms, 30)
  .map(([k, w]) => [`\`${k}\``, sliceOfRequest(k), w.n, Math.round(w.ms), Math.round((w.ms / w.n) * 10) / 10, Math.round(w.bytes / 1024)]))}

### WebSocket frames, by bytes sent

${table(["socket and type", "sent", "KB"], top(phaseSum((p) => p.wsOut), ([, w]) => w.bytes, 25)
  .map(([k, w]) => [`\`${k}\``, w.n, Math.round(w.bytes / 1024)]))}

### WebSocket frames received

${table(["socket and type", "received", "handler ms"], top(phaseSum((p) => p.wsIn), ([, w]) => w.n, 15)
  .map(([k, w]) => [`\`${k}\``, w.n, Math.round(w.ms)]))}

### Scheduled work, by time inside the callback

${table(["site and period", "slice", "runs", "ms"], top(phaseSum((p) => p.timers), ([, w]) => w.ms, 20)
  .map(([k, w]) => [`\`${k}\``, timerSlice(k), w.n, Math.round(w.ms)]))}

### Table access at run time, by time in SQLite

${table(["access", "statements", "ms"], top(phaseSum((p) => p.sql).filter(([k]) => tables.has(k.split(" ")[1]!)), ([, w]) => w.ms, 30)
  .map(([k, w]) => [`\`${k}\``, w.n, Math.round(w.ms)]))}

### CPU samples by source file (JS thread; native work charged to its caller)

${table(["file", "slice", "ms"], Object.entries<number>(measured.cpuProfile.byFile).slice(0, 30)
  .map(([f, ms]) => [`\`${f}\``, owner.get(f) ?? "-", Math.round(ms)]))}
` : ""}
## Tables written by more than one slice

A table moves to Rust only when every writer of it has moved, or the remaining writers call the new owner.

${table(["table", "writing slices"], [...writers].map(([t, files]) => [t, [...new Set([...files].map((f) => owner.get(f)!))].sort()] as const)
  .filter(([, ids]) => ids.length > 1).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).map(([t, ids]) => [`\`${t}\``, ids.join(", ")]))}
`;
writeFileSync(join(DIR, "map.md"), md);
console.log(rows.map((r) => `${r.id.padEnd(5)} lines ${String(r.lines).padStart(6)} routes ${String(r.routes).padStart(3)} tables ${r.tablesWritten}/${r.contestedTables.length} req ${r.requests} ms ${r.handlerMs} cpu ${r.cpuMs}`).join("\n"));
