/**
 * The two gates on random requests: what the truth table did not think of asking.
 * Pieces of the table's requests are recombined and damaged, both gates answer,
 * and every difference is printed. Exit 1 on the first run with one.
 *
 *   bun run scripts/rust-port/gate-diff.ts [requests=30000] [seed=1]
 */
import { resolve } from "node:path";
import { readBodies, withBunGate, type GateRequest } from "../../tests/gate-table/bun-gate";
import { callers, cases, PEERS, world } from "../../tests/gate-table/cases";

const total = Number(process.argv[2] ?? 30_000);
let state = Number(process.argv[3] ?? 1) >>> 0 || 1;
const random = (n: number) => {
  state ^= state << 13; state >>>= 0;
  state ^= state >>> 17;
  state ^= state << 5; state >>>= 0;
  return state % n;
};
const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;

const asked = cases().map((c) => ({ ...(c.caller ? callers[c.caller] : {}), ...c }) as GateRequest);
const pool = (name: string) => [...new Set(asked.flatMap((r) => r.headers.filter(([n]) => n === name).map(([, v]) => v)))];
const HEADERS = ["host", "origin", "cookie", "authorization", "x-topics-delegated-capability", "user-agent"];
const values = Object.fromEntries(HEADERS.map((name) => [name, pool(name)]));
const targets = [...new Set(asked.map((r) => r.target))];
const PIECES = [".", "..", "/", "\\", "%", "%2e", "%2F", "%00", ":", "@", "[", "]", "#", "?", " ", "\t", "\u00a0", "\u0085", "é", "A", "127.", "0x7f.1", "::", "%31", ";", "=", ",", "*", "|", "_", "localhost", "xn--", "api", "ws"];

function damage(value: string): string {
  let out = value;
  for (let i = random(3) + 1; i > 0; i--) {
    const at = random(out.length + 1);
    out = out.slice(0, at) + (random(3) === 0 ? "" : pick(PIECES)) + out.slice(at + random(3));
  }
  return out;
}

/** What a server can receive: latin-1, no control characters, no outer blanks. */
const header = (v: string) => v.replace(/[^\t\x20-\x7e\x80-\xff]/g, "").replace(/^[ \t]+|[ \t]+$/g, "");

function request(): GateRequest {
  const base = pick(asked);
  let headers = base.headers.map(([n, v]) => [n, v] as [string, string]);
  for (let i = random(4); i > 0; i--) {
    const name = pick(HEADERS);
    const value = pick(values[name]!.length ? values[name]! : [""]);
    if (random(3) === 0) headers = headers.filter(([n]) => n !== name);
    headers.push([name, random(2) ? damage(value) : value]);
  }
  let target = pick(targets);
  if (random(3) === 0) target = damage(target);
  if (!target.startsWith("/")) target = `/${target}`;
  target = target.replace(/[^\x21-\x7e]/g, "");
  return {
    method: random(2) ? base.method : pick(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
    target,
    headers: headers.map(([n, v]) => [n, header(v)]),
    peer: random(4) === 0 ? pick(PEERS) : base.peer,
    tunnel: random(8) === 0 ? !base.tunnel : base.tunnel,
    authOff: random(50) === 0,
    allowedOrigins: random(5) === 0 ? pick(["https://topics.example.net", "topics.example.net", "http://Mac.Lan:80, attacker.example.com", ""]) : base.allowedOrigins,
  };
}

const requests = Array.from({ length: total }, request);
const bun = withBunGate(world, (run) => requests.map(run));
await readBodies();

const crate = resolve(import.meta.dir, "../../native/gate");
const child = Bun.spawnSync(["cargo", "run", "--quiet", "--release", "--example", "answer"], { cwd: crate, stdin: Buffer.from(JSON.stringify({ world, requests })), stderr: "inherit", maxBuffer: 1 << 30 });
if (child.exitCode !== 0) throw new Error(`the Rust runner exited ${child.exitCode}`);
const rust = JSON.parse(child.stdout.toString()) as unknown[];

const canonical = (v: unknown) => JSON.stringify(v, Object.keys(v as object).sort());
const different = requests.flatMap((r, i) => (canonical(bun[i]) === canonical(rust[i]) ? [] : [{ request: r, bun: bun[i], rust: rust[i] }]));
const tally = new Map<string, number>();
for (const v of bun) tally.set(v.verdict, (tally.get(v.verdict) ?? 0) + 1);
console.log(`${total} requests, seed ${process.argv[3] ?? 1}: ${different.length} differ`);
console.log([...tally].map(([k, v]) => `${k}: ${v}`).join(" | "));
for (const d of different.slice(0, 15)) console.log(JSON.stringify(d));
process.exit(different.length ? 1 : 0);
