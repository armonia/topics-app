#!/usr/bin/env bun
/**
 * scripts/ci-dynamic-server.ts - the second CI server, born when the merge queue waits too long or
 * grows too deep, and deleted at the end of a paid hour if the queue is empty or the next hour does
 * not fit the budget (card 1559e9fe). In the last minutes of a paid hour that will be the last one it
 * is DRAINED first: its runners lose their labels, so the jobs they hold finish and no new one arrives.
 *
 * Decision logic is pure (`decide`), the Hetzner and GitHub calls are thin clients, `tick` glues them.
 * Nothing about a machine, an account or a location lives here: token, location, types, prices,
 * repo and budget come from the environment (see `configFromEnv`).
 *
 * BUDGET. One monthly budget for the on-demand servers. Hetzner bills every started hour, so a server
 * costs ceil(hours) x its price. Today's quota is (budget left at the start of the day) / (days left,
 * today included), never above twice the monthly average: what a day does not spend flows to the
 * next ones. The cap is rigid: a server is created only if one more hour fits both the month and
 * the day, and a running one is deleted just before the hour that would not fit.
 *
 * THE LEDGER LIVES IN HETZNER, not in a file: the spent amounts are labels of one free Hetzner object
 * (a firewall that also carries the ssh-only rule), and a running server is counted from its own
 * `created` field and from the price label it was born with. A crash between two calls loses nothing.
 *
 * PRICES come from Hetzner (GET /pricing, gross, the IPv4 address included), never from the environment.
 *
 * USAGE   bun run scripts/ci-dynamic-server.ts [--dry-run | --print-timer]   (a systemd timer on an always-on
 *         machine runs it every CI_DYNAMIC_TICK_MIN minutes: deploy/dynamic-ci/install-scheduler.sh)
 * ENV     HCLOUD_TOKEN, HCLOUD_LOCATION, HCLOUD_SERVER_TYPES ("type,type", tried in order:
 *         the first one that Hetzner can place wins), HCLOUD_IMAGE (default ubuntu-24.04),
 *         CI_DYNAMIC_BOOT_MIN (30: no runner online by then, the server is deleted),
 *         CI_DYNAMIC_BUDGET (currency per month, default 31.51), CI_DYNAMIC_THRESHOLD_MIN (45),
 *         CI_DYNAMIC_QUEUE_DEPTH (4: that many entries in the queue create the server without waiting),
 *         CI_DYNAMIC_DRAIN_MIN (35: minutes before the end of the last paid hour when it stops taking jobs;
 *         the delete comes up to two ticks before that end, so a running job has this minus 10),
 *         CI_DYNAMIC_TICK_MIN (5), CI_DYNAMIC_RUNNER_PREFIX (ci-dynamic), CI_DYNAMIC_ALERT_URL (optional
 *         webhook for failures), CI_REPO (owner/name), CI_RAW_BASE (optional), GH_TOKEN (admin)
 */

const HOUR = 3_600_000;
const MIN = 60_000;
const DAY = 24 * HOUR;
export const SERVER_LABEL = "topics-ci-dynamic";
export const LEDGER_LABEL = "topics-ci-ledger";
const PRICE_LABEL = "ci-dyn-price";

export type ServerType = { name: string; hourly: number };
export type Config = {
  token: string;
  location: string;
  /** Names in order of preference, from the environment. */
  typeNames: string[];
  /** The same types with the hourly price read from Hetzner (filled by `tick`). */
  types: ServerType[];
  bootMin: number;
  image: string;
  budget: number;
  thresholdMin: number;
  /** Entries in the merge queue that create the server without waiting for `thresholdMin`. */
  queueDepth: number;
  tickMin: number;
  /** Minutes left in the last paid hour under which the server takes no new job. */
  drainMin: number;
  repo: string;
  runnerPrefix: string;
  rawBase: string;
  alertUrl?: string;
  /** Where a tick records that Hetzner refused to create servers (project limit): the sentinel reads it. */
  stateFile?: string;
};

export type HServer = { id: number; name: string; created: string; status: string; labels: Record<string, string> };
export type QueueEntry = { enqueuedAt: string };
/** A delete that was started: the server stays counted until Hetzner confirms it is gone. */
export type Closing = { id: number; created: number; at: number; price: number };
/**
 * Spent so far by CLOSED servers, in thousandths of the currency. `closed` = the last server already folded in.
 * `lastTick` = when the previous run happened (the real rhythm of the scheduler), `closing` = a delete in flight.
 */
export type Ledger = { month: string; spent: number; day: string; daySpent: number; closed: number; lastTick?: number; closing?: Closing | null };

export type Action =
  | { kind: "create"; types: ServerType[] }
  | { kind: "delete"; id: number; reason: string }
  | { kind: "drain"; id: number; reason: string }
  | { kind: "none"; reason: string };

const thousandths = (x: number) => Math.round(x * 1000);
const monthKey = (t: number) => new Date(t).toISOString().slice(0, 7);
const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);

export function monthStartOf(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}
export function dayStartOf(now: number): number {
  return Math.floor(now / DAY) * DAY;
}
function daysInMonth(now: number): number {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
}

/** Hours billed from `created` to `until`: every started hour counts whole, at least one. */
export function billedHours(created: number, until: number): number {
  return Math.max(1, Math.ceil((until - created) / HOUR));
}

/** Hours of a server whose start lies before `boundary` (an hour that straddles it belongs to the earlier period). */
function hoursBefore(created: number, until: number, boundary: number): number {
  if (created >= boundary) return 0;
  return Math.min(billedHours(created, until), Math.ceil((boundary - created) / HOUR));
}

export function serverPriceThousandths(s: HServer, fallback: number): number {
  const v = Number(s.labels?.[PRICE_LABEL]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** What a server has cost until `until`, split into the part that belongs to that month and that day. */
export function costBetween(created: number, until: number, price: number): { month: number; day: number } {
  const total = billedHours(created, until);
  const month = (total - hoursBefore(created, until, monthStartOf(until))) * price;
  const day = (total - hoursBefore(created, until, dayStartOf(until))) * price;
  return { month, day };
}
export function openCost(s: HServer, price: number, now: number): { month: number; day: number } {
  return costBetween(Date.parse(s.created), now, price);
}

/** Folds a server whose delete is confirmed into the ledger, in the month and day it ended. */
export function foldClosing(ledger: Ledger, c: Closing): Ledger {
  const l = normalizeLedger(ledger, c.at);
  const cost = costBetween(c.created, c.at, c.price);
  return { ...l, spent: l.spent + cost.month, daySpent: l.daySpent + cost.day, closed: c.id, closing: null };
}

/** The ledger as it reads today: a past month or day counts for nothing. */
export function normalizeLedger(l: Ledger, now: number): Ledger {
  return { ...l, spent: l.month === monthKey(now) ? l.spent : 0, daySpent: l.day === dayKey(now) ? l.daySpent : 0, month: monthKey(now), day: dayKey(now) };
}

export type Spend = { monthSpent: number; daySpent: number; monthLeft: number; dayLeft: number; quota: number };

export function spendOf(ledger: Ledger, ours: HServer[], now: number, cfg: Pick<Config, "budget" | "types">): Spend {
  const l = normalizeLedger(ledger, now);
  let monthSpent = l.spent;
  let daySpent = l.daySpent;
  const fallback = thousandths(cfg.types[0]?.hourly ?? 0);
  for (const s of ours) {
    if (s.id === l.closed) continue;
    const c = openCost(s, serverPriceThousandths(s, fallback), now);
    monthSpent += c.month;
    daySpent += c.day;
  }
  const budget = thousandths(cfg.budget);
  const days = daysInMonth(now);
  const daysLeft = days - new Date(now).getUTCDate() + 1;
  const spentBeforeToday = monthSpent - daySpent;
  const quota = Math.max(0, Math.min((2 * budget) / days, (budget - spentBeforeToday) / daysLeft));
  return { monthSpent, daySpent, monthLeft: budget - monthSpent, dayLeft: quota - daySpent, quota };
}

/** Minutes left in the hour already paid. */
export function minutesLeft(created: number, now: number): number {
  return (HOUR - ((now - created) % HOUR)) / MIN;
}

/** Longest wait in minutes among the entries of the merge queue (0 when empty). */
export function maxWaitMin(queue: QueueEntry[], now: number): number {
  let max = 0;
  for (const q of queue) max = Math.max(max, (now - Date.parse(q.enqueuedAt)) / MIN);
  return max;
}

export function decide(i: { queue: QueueEntry[]; servers: HServer[]; ledger: Ledger; now: number; onlineRunners?: number; cfg: Pick<Config, "thresholdMin" | "queueDepth" | "budget" | "types" | "tickMin" | "bootMin" | "drainMin"> }): Action {
  const { queue, servers, ledger, now, cfg } = i;
  const ours = servers.filter((s) => s.labels?.[SERVER_LABEL] === "1");
  // The project limit leaves room for one extra server: never two.
  if (queue.length === 0 && !ours.length) return { kind: "none", reason: "queue empty, no server" };
  const spend = spendOf(ledger, ours, now, cfg);
  if (ours.length) {
    const s = ours[0];
    const price = serverPriceThousandths(s, thousandths(cfg.types[0]?.hourly ?? 0));
    const leftMin = minutesLeft(Date.parse(s.created), now);
    const lacksRoom = (at: Spend) => price > at.monthLeft || price > at.dayLeft;
    const spentWhat = (at: Spend) => (price > at.monthLeft ? "monthly budget spent" : "daily quota spent");
    const noRoom = lacksRoom(spend);
    // A delete that failed earlier: the server is still billing, so try again as soon as the budget does not hold it.
    if (ledger.closing?.id === s.id && noRoom) return { kind: "delete", id: s.id, reason: "retry of a failed delete: budget spent" };
    // Booted and never joined: the hours it bills are wasted.
    if (i.onlineRunners === 0 && now - Date.parse(s.created) >= cfg.bootMin * MIN) return { kind: "delete", id: s.id, reason: `no runner online ${cfg.bootMin} minutes after creation` };
    // The next started hour is billed whole: delete just before it if it would not fit the month or the day. The window
    // is the longest of the configured rhythm and the gap the scheduler really kept since its previous run.
    const realGapMin = ledger.lastTick ? (now - ledger.lastTick) / MIN : 0;
    const hourEnding = leftMin <= Math.max(2 * cfg.tickMin, realGapMin);
    // An empty queue can fill up again in minutes, and the started hour is paid anyway: keep the server until it ends.
    if (queue.length === 0 && hourEnding) return { kind: "delete", id: s.id, reason: "queue empty" };
    if (hourEnding && noRoom) return { kind: "delete", id: s.id, reason: spentWhat(spend) };
    // The delete would cut the running jobs: stop taking new ones early enough. Judged on the budget as it will read at
    // the delete (a paid hour ending after midnight UTC gets the new day's quota), and repeated every round until then.
    if (!hourEnding && leftMin <= cfg.drainMin) {
      const atDelete = spendOf(ledger, ours, now + (leftMin - cfg.tickMin) * MIN, cfg);
      if (lacksRoom(atDelete)) return { kind: "drain", id: s.id, reason: `${spentWhat(atDelete)}, drain: ${Math.round(leftMin)} min left in the paid hour` };
    }
    return { kind: "none", reason: queue.length === 0 ? "queue empty, hour already paid" : "server already exists" };
  }
  const deepQueue = queue.length >= cfg.queueDepth;
  if (!deepQueue && maxWaitMin(queue, now) <= cfg.thresholdMin) return { kind: "none", reason: "wait under threshold" };
  if (!cfg.types.length) return { kind: "none", reason: "price list unavailable" };
  // Rigid: the first started hour must fit the month and the day before anything is created.
  const affordable = cfg.types.filter((t) => thousandths(t.hourly) <= spend.monthLeft && thousandths(t.hourly) <= spend.dayLeft);
  if (!affordable.length) return { kind: "none", reason: spend.monthLeft < thousandths(cfg.types[0]?.hourly ?? 0) ? "monthly budget reached" : "daily quota reached" };
  return { kind: "create", types: affordable };
}

/** cloud-init user data: it only writes the environment and starts the bootstrap recipe from the repo. */
export function cloudInit(cfg: Pick<Config, "repo" | "rawBase" | "runnerPrefix">, regToken: string): string {
  return `#cloud-config
package_update: false
write_files:
  - path: /root/ci-env
    permissions: "0600"
    content: |
      REG_TOKEN=${regToken}
      URL=https://github.com/${cfg.repo}
      RUNNER_PREFIX=${cfg.runnerPrefix}
      RAW_BASE=${cfg.rawBase}/deploy/permanent-node
      N=4
      N_LIGHT=2
runcmd:
  - [bash, -c, "curl -fsSL ${cfg.rawBase}/deploy/dynamic-ci/bootstrap.sh -o /root/bootstrap.sh"]
  - [bash, -c, "set -a; . /root/ci-env; set +a; bash /root/bootstrap.sh > /var/log/ci-bootstrap.log 2>&1; rm -f /root/ci-env"]
`;
}

export function configFromEnv(env: Record<string, string | undefined> = process.env): Config {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`missing ${k}`);
    return v;
  };
  const repo = need("CI_REPO");
  const typeNames = need("HCLOUD_SERVER_TYPES")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!typeNames.length) throw new Error("HCLOUD_SERVER_TYPES is empty");
  return {
    token: need("HCLOUD_TOKEN"),
    location: need("HCLOUD_LOCATION"),
    typeNames,
    types: [],
    bootMin: Number(env.CI_DYNAMIC_BOOT_MIN || 30),
    image: env.HCLOUD_IMAGE || "ubuntu-24.04",
    budget: Number(env.CI_DYNAMIC_BUDGET || 31.51),
    thresholdMin: Number(env.CI_DYNAMIC_THRESHOLD_MIN || 45),
    queueDepth: Number(env.CI_DYNAMIC_QUEUE_DEPTH || 4),
    tickMin: Number(env.CI_DYNAMIC_TICK_MIN || 5),
    drainMin: Number(env.CI_DYNAMIC_DRAIN_MIN || 35),
    repo,
    runnerPrefix: env.CI_DYNAMIC_RUNNER_PREFIX || "ci-dynamic",
    rawBase: env.CI_RAW_BASE || `https://raw.githubusercontent.com/${repo}/main`,
    alertUrl: env.CI_DYNAMIC_ALERT_URL || undefined,
    stateFile: env.CI_DYNAMIC_STATE_FILE || "/var/lib/ci-dynamic-server/state.json",
  };
}

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

type Fetch = typeof fetch;
const HETZNER_API = "https://api.hetzner.cloud/v1";
const authHeaders = (cfg: Config) => ({ Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" });

export class HetznerError extends Error {
  constructor(
    public status: number,
    public code: string,
    what: string,
  ) {
    super(`hetzner ${what} ${status} ${code}`);
  }
}
async function failure(r: Response, what: string): Promise<HetznerError> {
  const j = (await r.json().catch(() => ({}))) as { error?: { code?: string } };
  return new HetznerError(r.status, j.error?.code ?? "unknown", what);
}

export async function listServers(cfg: Config, f: Fetch = fetch): Promise<HServer[]> {
  const r = await f(`${HETZNER_API}/servers?label_selector=${SERVER_LABEL}%3D1`, { headers: authHeaders(cfg) });
  if (!r.ok) throw await failure(r, "list");
  return ((await r.json()) as { servers: HServer[] }).servers;
}

type LedgerBox = { id: number; labels: Record<string, string> };

function ledgerFromLabels(l: Record<string, string>): Ledger {
  const closing = l.closing_id ? { id: Number(l.closing_id), created: Number(l.closing_created) * 1000, at: Number(l.closing_at) * 1000, price: Number(l.closing_price) } : null;
  return { month: l.month ?? "", spent: Number(l.spent ?? 0), day: l.day ?? "", daySpent: Number(l.day_spent ?? 0), closed: Number(l.closed ?? 0), lastTick: Number(l.last_tick ?? 0) * 1000, closing };
}
function labelsFromLedger(l: Ledger): Record<string, string> {
  const out: Record<string, string> = { [LEDGER_LABEL]: "1", month: l.month, spent: String(l.spent), day: l.day, day_spent: String(l.daySpent), closed: String(l.closed), last_tick: String(Math.floor((l.lastTick ?? 0) / 1000)) };
  if (l.closing) Object.assign(out, { closing_id: String(l.closing.id), closing_created: String(Math.floor(l.closing.created / 1000)), closing_at: String(Math.floor(l.closing.at / 1000)), closing_price: String(l.closing.price) });
  return out;
}

/** The Hetzner object that holds the ledger; `create` makes it (a firewall: ssh in, nothing else). */
export async function ledgerBox(cfg: Config, create: boolean, f: Fetch = fetch): Promise<LedgerBox | null> {
  const r = await f(`${HETZNER_API}/firewalls?label_selector=${LEDGER_LABEL}%3D1`, { headers: authHeaders(cfg) });
  if (!r.ok) throw await failure(r, "firewall list");
  const found = ((await r.json()) as { firewalls: LedgerBox[] }).firewalls[0];
  if (found || !create) return found ?? null;
  const body = {
    name: "ci-dynamic-ledger",
    labels: { [LEDGER_LABEL]: "1" },
    rules: [{ direction: "in", protocol: "tcp", port: "22", source_ips: ["0.0.0.0/0"] }],
  };
  const c = await f(`${HETZNER_API}/firewalls`, { method: "POST", headers: authHeaders(cfg), body: JSON.stringify(body) });
  if (!c.ok) throw await failure(c, "firewall create");
  return ((await c.json()) as { firewall: LedgerBox }).firewall;
}

export async function writeLedger(cfg: Config, box: LedgerBox, ledger: Ledger, f: Fetch = fetch): Promise<void> {
  const r = await f(`${HETZNER_API}/firewalls/${box.id}`, { method: "PUT", headers: authHeaders(cfg), body: JSON.stringify({ labels: labelsFromLedger(ledger) }) });
  if (!r.ok) throw await failure(r, "ledger write");
}

export async function createServer(cfg: Config, type: ServerType, firewallId: number, userData: string, name: string, f: Fetch = fetch): Promise<HServer> {
  const body = {
    name,
    server_type: type.name,
    location: cfg.location,
    image: cfg.image,
    user_data: userData,
    start_after_create: true,
    public_net: { enable_ipv4: true, enable_ipv6: false },
    firewalls: [{ firewall: firewallId }],
    labels: { [SERVER_LABEL]: "1", [PRICE_LABEL]: String(thousandths(type.hourly)), "ci-dyn-type": type.name },
  };
  const r = await f(`${HETZNER_API}/servers`, { method: "POST", headers: authHeaders(cfg), body: JSON.stringify(body) });
  if (!r.ok) throw await failure(r, "create");
  return ((await r.json()) as { server: HServer }).server;
}

export async function deleteServer(cfg: Config, id: number, f: Fetch = fetch): Promise<void> {
  const r = await f(`${HETZNER_API}/servers/${id}`, { method: "DELETE", headers: authHeaders(cfg) });
  if (!r.ok) throw await failure(r, "delete");
}

export async function mergeQueue(cfg: Config, ghToken: string, f: Fetch = fetch): Promise<QueueEntry[]> {
  const [owner, name] = cfg.repo.split("/");
  const query = `query($o:String!,$n:String!){repository(owner:$o,name:$n){mergeQueue(branch:"main"){entries(first:100){nodes{enqueuedAt}}}}}`;
  const r = await f("https://api.github.com/graphql", { method: "POST", headers: { Authorization: `Bearer ${ghToken}` }, body: JSON.stringify({ query, variables: { o: owner, n: name } }) });
  if (!r.ok) throw new Error(`github queue ${r.status}`);
  const j = (await r.json()) as { data?: { repository?: { mergeQueue?: { entries?: { nodes: QueueEntry[] } } | null } } };
  return j.data?.repository?.mergeQueue?.entries?.nodes ?? [];
}

export async function registrationToken(cfg: Config, ghToken: string, f: Fetch = fetch): Promise<string> {
  const r = await f(`https://api.github.com/repos/${cfg.repo}/actions/runners/registration-token`, { method: "POST", headers: { Authorization: `Bearer ${ghToken}` } });
  if (!r.ok) throw new Error(`github registration-token ${r.status}`);
  return ((await r.json()) as { token: string }).token;
}

export type GhRunner = { id: number; name: string; status: string; busy: boolean; labels: { name: string }[] };

export async function listRunners(cfg: Config, ghToken: string, f: Fetch = fetch): Promise<GhRunner[]> {
  const r = await f(`https://api.github.com/repos/${cfg.repo}/actions/runners?per_page=100`, { headers: { Authorization: `Bearer ${ghToken}` } });
  if (!r.ok) throw new Error(`github runners list ${r.status}`);
  return ((await r.json()) as { runners: GhRunner[] }).runners.filter((x) => x.name.startsWith(`${cfg.runnerPrefix}-`));
}

/**
 * Strips every custom label from our runners. GitHub gives a job only to a runner that carries all the labels it asks
 * for, and ours have no default ones (--no-default-labels): a bare runner gets nothing new while the job it holds goes
 * on. Nothing puts them back (scripts/ci-permanent-reserve.sh restores only the permanent node's). Safe to repeat.
 */
export async function drainRunners(cfg: Config, ghToken: string, f: Fetch = fetch): Promise<number> {
  const withLabels = (await listRunners(cfg, ghToken, f)).filter((x) => x.labels.length > 0);
  const refused: string[] = [];
  for (const x of withLabels) {
    const d = await f(`https://api.github.com/repos/${cfg.repo}/actions/runners/${x.id}/labels`, { method: "DELETE", headers: { Authorization: `Bearer ${ghToken}` } });
    if (!d.ok && d.status !== 404) refused.push(`${x.name} ${d.status}`);
  }
  if (refused.length) throw new Error(`github runner labels delete: ${refused.join(", ")}`);
  return withLabels.length;
}

/** The jobs a server is running, as the log reports them. */
function runningJobs(runners: GhRunner[] | undefined): string {
  if (!runners) return "running jobs unknown";
  const busy = runners.filter((x) => x.busy).map((x) => x.name);
  return `${busy.length} job(s) still running${busy.length ? ` (${busy.join(", ")})` : ""}`;
}

/** Said at creation: how long the budget keeps this server, so nobody is surprised when it stops taking jobs. */
function lifeForecast(cfg: Config, ledger: Ledger, hourly: number, now: number): string {
  const spend = spendOf(ledger, [], now, cfg);
  const hours = Math.floor(Math.min(spend.monthLeft, spend.dayLeft) / thousandths(hourly));
  const end = now + hours * HOUR;
  const clock = (t: number) => `${new Date(t).toISOString().slice(11, 16)} UTC`;
  return `budget covers ${hours} paid hour(s): stops taking new jobs at ${clock(end - cfg.drainMin * MIN)}, deleted by ${clock(end)} (later if the day's quota renews at midnight UTC first)`;
}

/** Removes the runners of the deleted server: our prefix AND offline, so a runner that is still working is never touched. */
export async function removeRunners(cfg: Config, ghToken: string, f: Fetch = fetch): Promise<number> {
  const offline = (await listRunners(cfg, ghToken, f)).filter((x) => x.status === "offline");
  for (const x of offline) {
    const d = await f(`https://api.github.com/repos/${cfg.repo}/actions/runners/${x.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${ghToken}` } });
    if (!d.ok && d.status !== 404) throw new Error(`github runner delete ${d.status}`);
  }
  return offline.length;
}

type Gross = { price_hourly: { net: string; gross: string }; location: string };
type PriceList = { pricing: { server_types: { name: string; prices: Gross[] }[]; primary_ips: { type: string; prices: Gross[] }[] } };

/** Hourly price per type at our location, gross and with the IPv4 address (the one we keep) included. Types Hetzner does not price here are dropped. */
export async function resolveTypes(cfg: Config, f: Fetch = fetch): Promise<ServerType[]> {
  const r = await f(`${HETZNER_API}/pricing`, { headers: authHeaders(cfg) });
  if (!r.ok) throw await failure(r, "pricing");
  const p = ((await r.json()) as PriceList).pricing;
  const ipv4 = Number(p.primary_ips.find((x) => x.type === "ipv4")?.prices.find((x) => x.location === cfg.location)?.price_hourly.gross);
  if (!Number.isFinite(ipv4)) throw new Error(`no IPv4 price at ${cfg.location}`);
  const out: ServerType[] = [];
  for (const name of cfg.typeNames) {
    const gross = Number(p.server_types.find((x) => x.name === name)?.prices.find((x) => x.location === cfg.location)?.price_hourly.gross);
    if (Number.isFinite(gross)) out.push({ name, hourly: gross + ipv4 });
  }
  if (!out.length) throw new Error(`none of ${cfg.typeNames.join(",")} is priced at ${cfg.location}`);
  return out;
}

/** The systemd timer that runs this script: its interval IS the configured tick, so the two never disagree. */
export function timerUnit(tickMin: number): string {
  return `[Unit]
Description=On-demand CI server: one decision round

[Timer]
OnBootSec=${tickMin}min
OnUnitActiveSec=${tickMin}min
AccuracySec=10s

[Install]
WantedBy=timers.target
`;
}

/** A failure must not be silent: stderr always, the webhook when one is configured. */
export async function alert(cfg: Config, message: string, f: Fetch = fetch): Promise<void> {
  console.error(`[ci-dynamic-server] ${message}`);
  if (!cfg.alertUrl) return;
  await f(cfg.alertUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `ci-dynamic-server: ${message}` }) }).catch(() => undefined);
}

/** Writes the sentinel state file. A write failure is reported, never thrown: the tick must still exit 0. */
async function writeState(cfg: Config, state: "limit_reached" | "ok", reason: string, now: number): Promise<void> {
  if (!cfg.stateFile) return;
  try {
    await mkdir(dirname(cfg.stateFile), { recursive: true });
    await writeFile(cfg.stateFile, JSON.stringify({ state, reason, at: new Date(now).toISOString() }) + "\n");
  } catch (e) {
    console.error(`[ci-dynamic-server] cannot write the state file ${cfg.stateFile}: ${String(e)}`);
  }
}

/** The "limit reached" state for the sentinel. */
export const recordLimit = (cfg: Config, reason: string, now: number): Promise<void> => writeState(cfg, "limit_reached", reason, now);

/** The "ok" state: a creation went through, so any earlier limit no longer holds. */
export const recordOk = (cfg: Config, now: number): Promise<void> => writeState(cfg, "ok", "server created", now);

export async function tick(base: Config, ghToken: string, now = Date.now(), dryRun = false, f: Fetch = fetch): Promise<Action> {
  // Without the price list nothing can be created, but a running server must still be decided on: it carries its own price in its label.
  let types: ServerType[] = [];
  try {
    types = await resolveTypes(base, f);
  } catch (e) {
    await alert(base, `price list unavailable, no creation this round: ${String(e)}`, f);
  }
  const cfg: Config = { ...base, types };
  const servers = await listServers(cfg, f);
  const box = await ledgerBox(cfg, false, f);
  let ledger: Ledger = box ? ledgerFromLabels(box.labels) : { month: "", spent: 0, day: "", daySpent: 0, closed: 0, lastTick: 0, closing: null };
  // A delete that went through but whose ledger write did not: Hetzner no longer lists the server, fold it now.
  if (ledger.closing && !servers.some((s) => s.id === ledger.closing?.id)) {
    ledger = foldClosing(ledger, ledger.closing);
    if (box && !dryRun) await writeLedger(cfg, box, ledger, f);
  }
  const ours = servers.filter((s) => s.labels?.[SERVER_LABEL] === "1");
  let runners: GhRunner[] | undefined;
  if (ours.length) {
    try {
      runners = await listRunners(cfg, ghToken, f);
    } catch (e) {
      await alert(cfg, `cannot read the runners: ${String(e)}`, f);
    }
  }
  const onlineRunners = runners?.filter((x) => x.status === "online").length;
  const action = decide({ queue: await mergeQueue(cfg, ghToken, f), servers, ledger, now, onlineRunners, cfg });
  if (dryRun) return action;
  const fw = box ?? (action.kind === "create" || action.kind === "delete" ? await ledgerBox(cfg, true, f) : null);
  const stamp = async (l: Ledger) => {
    if (fw) await writeLedger(cfg, fw, { ...l, lastTick: now }, f);
  };
  if (action.kind === "create") {
    if (!fw) throw new Error("ledger box missing");
    const ud = cloudInit(cfg, await registrationToken(cfg, ghToken, f));
    let last: unknown;
    for (const t of action.types) {
      try {
        await createServer(cfg, t, fw.id, ud, `ci-dynamic-${now}`, f);
        console.log(`[ci-dynamic-server] created ci-dynamic-${now} (${t.name}): ${lifeForecast(cfg, ledger, t.hourly, now)}`);
        await recordOk(cfg, now);
        await stamp(ledger);
        return action;
      } catch (e) {
        last = e;
        // Capacity ran out for this type: the next one in the list is the fallback. Anything else stops here.
        if (!(e instanceof HetznerError) || !["resource_unavailable", "placement_error"].includes(e.code)) break;
      }
    }
    // The project is at its Hetzner limit (403 resource_limit_exceeded): retrying every tick cannot work. Record it where the
    // sentinel looks and finish the tick cleanly instead of crashing the unit on every run. Raising the limit is a human decision.
    if (last instanceof HetznerError && last.code === "resource_limit_exceeded") {
      const reason = `limite raggiunto: ${String(last)}`;
      await alert(cfg, reason, f);
      await recordLimit(cfg, reason, now);
      return { kind: "none", reason };
    }
    await alert(cfg, `create failed: ${String(last)}`, f);
    throw last;
  }
  if (action.kind === "drain") {
    await stamp(ledger);
    try {
      const drained = await drainRunners(cfg, ghToken, f);
      console.log(`[ci-dynamic-server] server ${action.id}: ${action.reason}; ${drained} runner(s) drained now; ${runningJobs(runners)}`);
    } catch (e) {
      await alert(cfg, `drain of server ${action.id} failed, it may still take jobs, retried next round: ${String(e)}`, f);
    }
    return action;
  }
  if (action.kind === "delete") {
    const s = servers.find((x) => x.id === action.id);
    if (!s) return action;
    console.log(`[ci-dynamic-server] deleting server ${s.id}: ${action.reason}; ${Math.round(minutesLeft(Date.parse(s.created), now))} min left in the paid hour; ${runningJobs(runners)}`);
    const fallback = thousandths(cfg.types[0]?.hourly ?? 0);
    const closing: Closing = { id: s.id, created: Date.parse(s.created), at: now, price: serverPriceThousandths(s, fallback) };
    // The server stays in the count until Hetzner says it is gone: only the intent is written now.
    ledger = { ...normalizeLedger(ledger, now), closing };
    await stamp(ledger);
    try {
      await deleteServer(cfg, action.id, f);
    } catch (e) {
      await alert(cfg, `delete of server ${action.id} FAILED (${action.reason}), it keeps billing and stays in the count: ${String(e)}`, f);
      throw e;
    }
    await stamp(foldClosing(ledger, closing));
    if (action.reason.startsWith("no runner online")) await alert(cfg, `server ${action.id} deleted: ${action.reason}`, f);
    try {
      await removeRunners(cfg, ghToken, f);
    } catch (e) {
      await alert(cfg, `server ${action.id} deleted but its runners stay registered: ${String(e)}`, f);
    }
    return action;
  }
  await stamp(ledger);
  return action;
}

if (import.meta.main) {
  if (process.argv.includes("--print-timer")) {
    process.stdout.write(timerUnit(Number(process.env.CI_DYNAMIC_TICK_MIN || 5)));
  } else {
    const ghToken = process.env.GH_TOKEN;
    if (!ghToken) throw new Error("missing GH_TOKEN");
    const a = await tick(configFromEnv(), ghToken, Date.now(), process.argv.includes("--dry-run"));
    console.log(JSON.stringify(a));
  }
}
