#!/usr/bin/env bun
/**
 * scripts/ci-dynamic-server.ts - the second CI server, born when the merge queue waits too long
 * and deleted when the queue is empty or the budget is spent (card 1559e9fe).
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
 * USAGE   bun run scripts/ci-dynamic-server.ts [--dry-run]   (run it every few minutes, TICK_MIN)
 * ENV     HCLOUD_TOKEN, HCLOUD_LOCATION, HCLOUD_SERVER_TYPES ("type:price,type:price", tried in order:
 *         the first one that Hetzner can place wins), HCLOUD_IMAGE (default ubuntu-24.04),
 *         CI_DYNAMIC_BUDGET (currency per month, default 31.51), CI_DYNAMIC_THRESHOLD_MIN (45),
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
  types: ServerType[];
  image: string;
  budget: number;
  thresholdMin: number;
  tickMin: number;
  repo: string;
  runnerPrefix: string;
  rawBase: string;
  alertUrl?: string;
};

export type HServer = { id: number; name: string; created: string; status: string; labels: Record<string, string> };
export type QueueEntry = { enqueuedAt: string };
/** Spent so far by CLOSED servers, in thousandths of the currency. `closed` = the last server already folded in. */
export type Ledger = { month: string; spent: number; day: string; daySpent: number; closed: number };

export type Action =
  | { kind: "create"; types: ServerType[] }
  | { kind: "delete"; id: number; reason: string }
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

/** What a still-open server has cost, split into the part that belongs to this month and to today. */
export function openCost(s: HServer, price: number, now: number): { month: number; day: number } {
  const created = Date.parse(s.created);
  const total = billedHours(created, now);
  const month = (total - hoursBefore(created, now, monthStartOf(now))) * price;
  const day = (total - hoursBefore(created, now, dayStartOf(now))) * price;
  return { month, day };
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

/** Longest wait in minutes among the entries of the merge queue (0 when empty). */
export function maxWaitMin(queue: QueueEntry[], now: number): number {
  let max = 0;
  for (const q of queue) max = Math.max(max, (now - Date.parse(q.enqueuedAt)) / MIN);
  return max;
}

export function decide(i: { queue: QueueEntry[]; servers: HServer[]; ledger: Ledger; now: number; cfg: Pick<Config, "thresholdMin" | "budget" | "types" | "tickMin"> }): Action {
  const { queue, servers, ledger, now, cfg } = i;
  const ours = servers.filter((s) => s.labels?.[SERVER_LABEL] === "1");
  // The project limit leaves room for one extra server: never two.
  if (queue.length === 0) return ours.length ? { kind: "delete", id: ours[0].id, reason: "queue empty" } : { kind: "none", reason: "queue empty, no server" };
  const spend = spendOf(ledger, ours, now, cfg);
  if (ours.length) {
    const s = ours[0];
    const price = serverPriceThousandths(s, thousandths(cfg.types[0]?.hourly ?? 0));
    const intoHour = (now - Date.parse(s.created)) % HOUR;
    const leftMin = (HOUR - intoHour) / MIN;
    // The next started hour is billed whole: delete just before it if it would not fit the month or the day.
    if (leftMin <= 2 * cfg.tickMin && (price > spend.monthLeft || price > spend.dayLeft)) {
      return { kind: "delete", id: s.id, reason: price > spend.monthLeft ? "monthly budget spent" : "daily quota spent" };
    }
    return { kind: "none", reason: "server already exists" };
  }
  if (maxWaitMin(queue, now) <= cfg.thresholdMin) return { kind: "none", reason: "wait under threshold" };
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
  const types = need("HCLOUD_SERVER_TYPES")
    .split(",")
    .map((p) => {
      const [name, price] = p.trim().split(":");
      if (!name || !(Number(price) > 0)) throw new Error(`bad HCLOUD_SERVER_TYPES entry: ${p}`);
      return { name, hourly: Number(price) };
    });
  return {
    token: need("HCLOUD_TOKEN"),
    location: need("HCLOUD_LOCATION"),
    types,
    image: env.HCLOUD_IMAGE || "ubuntu-24.04",
    budget: Number(env.CI_DYNAMIC_BUDGET || 31.51),
    thresholdMin: Number(env.CI_DYNAMIC_THRESHOLD_MIN || 45),
    tickMin: Number(env.CI_DYNAMIC_TICK_MIN || 5),
    repo,
    runnerPrefix: env.CI_DYNAMIC_RUNNER_PREFIX || "ci-dynamic",
    rawBase: env.CI_RAW_BASE || `https://raw.githubusercontent.com/${repo}/main`,
    alertUrl: env.CI_DYNAMIC_ALERT_URL || undefined,
  };
}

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
  return { month: l.month ?? "", spent: Number(l.spent ?? 0), day: l.day ?? "", daySpent: Number(l.day_spent ?? 0), closed: Number(l.closed ?? 0) };
}
function labelsFromLedger(l: Ledger): Record<string, string> {
  return { [LEDGER_LABEL]: "1", month: l.month, spent: String(l.spent), day: l.day, day_spent: String(l.daySpent), closed: String(l.closed) };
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

/** Removes the runners the deleted server registered (the ones named with our prefix), through the admin token. */
export async function removeRunners(cfg: Config, ghToken: string, f: Fetch = fetch): Promise<number> {
  const h = { Authorization: `Bearer ${ghToken}` };
  const r = await f(`https://api.github.com/repos/${cfg.repo}/actions/runners?per_page=100`, { headers: h });
  if (!r.ok) throw new Error(`github runners list ${r.status}`);
  const runners = ((await r.json()) as { runners: { id: number; name: string }[] }).runners.filter((x) => x.name.startsWith(`${cfg.runnerPrefix}-`));
  for (const x of runners) {
    const d = await f(`https://api.github.com/repos/${cfg.repo}/actions/runners/${x.id}`, { method: "DELETE", headers: h });
    if (!d.ok && d.status !== 404) throw new Error(`github runner delete ${d.status}`);
  }
  return runners.length;
}

/** A failure must not be silent: stderr always, the webhook when one is configured. */
export async function alert(cfg: Config, message: string, f: Fetch = fetch): Promise<void> {
  console.error(`[ci-dynamic-server] ${message}`);
  if (!cfg.alertUrl) return;
  await f(cfg.alertUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `ci-dynamic-server: ${message}` }) }).catch(() => undefined);
}

export async function tick(cfg: Config, ghToken: string, now = Date.now(), dryRun = false, f: Fetch = fetch): Promise<Action> {
  const servers = await listServers(cfg, f);
  const box = await ledgerBox(cfg, false, f);
  const ledger = box ? ledgerFromLabels(box.labels) : { month: "", spent: 0, day: "", daySpent: 0, closed: 0 };
  const action = decide({ queue: await mergeQueue(cfg, ghToken, f), servers, ledger, now, cfg });
  if (dryRun) return action;
  if (action.kind === "create") {
    const fw = box ?? (await ledgerBox(cfg, true, f));
    if (!fw) throw new Error("ledger box missing");
    const ud = cloudInit(cfg, await registrationToken(cfg, ghToken, f));
    let last: unknown;
    for (const t of action.types) {
      try {
        await createServer(cfg, t, fw.id, ud, `ci-dynamic-${now}`, f);
        return action;
      } catch (e) {
        last = e;
        // Capacity ran out for this type: the next one in the list is the fallback. Anything else stops here.
        if (!(e instanceof HetznerError) || !["resource_unavailable", "placement_error"].includes(e.code)) break;
      }
    }
    await alert(cfg, `create failed: ${String(last)}`, f);
    throw last;
  }
  if (action.kind === "delete") {
    const s = servers.find((x) => x.id === action.id);
    const fw = box ?? (await ledgerBox(cfg, true, f));
    if (s && fw) {
      // Fold the cost into the ledger BEFORE the delete: a crash in between leaves the id in `closed`, so it is not counted twice.
      const l = normalizeLedger(ledger, now);
      if (s.id !== l.closed) {
        const c = openCost(s, serverPriceThousandths(s, thousandths(cfg.types[0]?.hourly ?? 0)), now);
        await writeLedger(cfg, fw, { ...l, spent: l.spent + c.month, daySpent: l.daySpent + c.day, closed: s.id }, f);
      }
    }
    try {
      await deleteServer(cfg, action.id, f);
    } catch (e) {
      await alert(cfg, `delete of server ${action.id} FAILED (${action.reason}), it keeps billing: ${String(e)}`, f);
      throw e;
    }
    try {
      await removeRunners(cfg, ghToken, f);
    } catch (e) {
      await alert(cfg, `server ${action.id} deleted but its runners stay registered: ${String(e)}`, f);
    }
  }
  return action;
}

if (import.meta.main) {
  const ghToken = process.env.GH_TOKEN;
  if (!ghToken) throw new Error("missing GH_TOKEN");
  const a = await tick(configFromEnv(), ghToken, Date.now(), process.argv.includes("--dry-run"));
  console.log(JSON.stringify(a));
}
