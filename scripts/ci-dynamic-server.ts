#!/usr/bin/env bun
/**
 * scripts/ci-dynamic-server.ts - the second CI server, born when the merge queue waits too long
 * and deleted when the queue is empty (card 1559e9fe).
 *
 * Decision logic is pure (`decide`), the Hetzner and GitHub calls are thin clients, and `tick`
 * glues them. Nothing about a machine, an account or a location lives here: token, location, type,
 * image, repo and prices come from the environment (see `configFromEnv`).
 *
 * Billing: Hetzner bills every started hour, so a server counts ceil(hours) and the month ledger
 * (a JSON file, because a deleted server disappears from the API) is the budget's source of truth.
 *
 * USAGE   bun run scripts/ci-dynamic-server.ts [--dry-run]
 * ENV     HCLOUD_TOKEN, HCLOUD_LOCATION, HCLOUD_SERVER_TYPE, HCLOUD_IMAGE (default ubuntu-24.04),
 *         HCLOUD_HOURLY_PRICE (currency per hour), HCLOUD_FIREWALL_ID (optional),
 *         HCLOUD_SSH_KEY (optional name), CI_DYNAMIC_BUDGET (default 10), CI_DYNAMIC_THRESHOLD_MIN (45),
 *         CI_DYNAMIC_STATE (ledger path), CI_REPO (owner/name), GH_TOKEN (admin: runners + queue read)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const HOUR = 3_600_000;
const MIN = 60_000;
export const SERVER_LABEL = "topics-ci-dynamic";

export type Config = {
  token: string;
  location: string;
  serverType: string;
  image: string;
  hourlyPrice: number;
  budget: number;
  thresholdMin: number;
  repo: string;
  statePath: string;
  firewallId?: number;
  sshKey?: string;
  runnersScriptUrl: string;
};

export type HServer = { id: number; name: string; created: string; status: string; labels: Record<string, string> };
export type QueueEntry = { enqueuedAt: string };
export type LedgerEntry = { id: number; start: number; end: number | null };
export type Ledger = { servers: LedgerEntry[] };

export type Action = { kind: "create" } | { kind: "delete"; id: number } | { kind: "none"; reason: string };

/** Each started hour counts whole; an open entry runs until `now`. */
export function billedHours(ledger: Ledger, now: number, monthStart: number): number {
  let total = 0;
  for (const e of ledger.servers) {
    const end = e.end ?? now;
    if (end <= monthStart) continue;
    const from = Math.max(e.start, monthStart);
    total += Math.max(1, Math.ceil((end - from) / HOUR));
  }
  return total;
}

export function monthStartOf(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** Longest wait in minutes among the entries of the merge queue (0 when empty). */
export function maxWaitMin(queue: QueueEntry[], now: number): number {
  let max = 0;
  for (const q of queue) max = Math.max(max, (now - Date.parse(q.enqueuedAt)) / MIN);
  return max;
}

export function decide(i: { queue: QueueEntry[]; servers: HServer[]; ledger: Ledger; now: number; cfg: Pick<Config, "thresholdMin" | "budget" | "hourlyPrice"> }): Action {
  const { queue, servers, ledger, now, cfg } = i;
  const ours = servers.filter((s) => s.labels?.[SERVER_LABEL] === "1");
  // The project limit leaves room for one extra server: never two.
  if (queue.length === 0) return ours.length ? { kind: "delete", id: ours[0].id } : { kind: "none", reason: "queue empty, no server" };
  if (ours.length) return { kind: "none", reason: "server already exists" };
  if (maxWaitMin(queue, now) <= cfg.thresholdMin) return { kind: "none", reason: "wait under threshold" };
  const maxHours = Math.floor(cfg.budget / cfg.hourlyPrice);
  // One more started hour must still fit under the cap.
  if (billedHours(ledger, now, monthStartOf(now)) + 1 > maxHours) return { kind: "none", reason: "monthly budget reached" };
  return { kind: "create" };
}

/** cloud-init user data: firewall with ssh only, then the same runner recipe as the permanent node. */
export function cloudInit(cfg: Pick<Config, "repo" | "runnersScriptUrl">, regToken: string, removeToken: string): string {
  return `#cloud-config
package_update: false
write_files:
  - path: /root/ci-env
    permissions: "0600"
    content: |
      REG_TOKEN=${regToken}
      REMOVE_TOKEN=${removeToken}
      URL=https://github.com/${cfg.repo}
      N=4
      N_LIGHT=2
runcmd:
  - [bash, -c, "fallocate -l 8G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile"]
  - [bash, -c, "for t in iptables ip6tables; do $t -P INPUT ACCEPT; $t -A INPUT -i lo -j ACCEPT; $t -A INPUT -m state --state ESTABLISHED,RELATED -j ACCEPT; $t -A INPUT -p tcp --dport 22 -j ACCEPT; $t -P INPUT DROP; done"]
  - [bash, -c, "curl -fsSL ${cfg.runnersScriptUrl} -o /root/ci-runners.sh"]
  - [bash, -c, "set -a; . /root/ci-env; set +a; bash /root/ci-runners.sh > /var/log/ci-bootstrap.log 2>&1; rm -f /root/ci-env"]
`;
}

export function configFromEnv(env: Record<string, string | undefined> = process.env): Config {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`missing ${k}`);
    return v;
  };
  const repo = need("CI_REPO");
  return {
    token: need("HCLOUD_TOKEN"),
    location: need("HCLOUD_LOCATION"),
    serverType: need("HCLOUD_SERVER_TYPE"),
    image: env.HCLOUD_IMAGE || "ubuntu-24.04",
    hourlyPrice: Number(need("HCLOUD_HOURLY_PRICE")),
    budget: Number(env.CI_DYNAMIC_BUDGET || 10),
    thresholdMin: Number(env.CI_DYNAMIC_THRESHOLD_MIN || 45),
    repo,
    statePath: env.CI_DYNAMIC_STATE || "ci-dynamic-ledger.json",
    firewallId: env.HCLOUD_FIREWALL_ID ? Number(env.HCLOUD_FIREWALL_ID) : undefined,
    sshKey: env.HCLOUD_SSH_KEY || undefined,
    runnersScriptUrl: env.CI_RUNNERS_SCRIPT_URL || `https://raw.githubusercontent.com/${repo}/main/deploy/permanent-node/ci-runners.sh`,
  };
}

type Fetch = typeof fetch;

export async function listServers(cfg: Config, f: Fetch = fetch): Promise<HServer[]> {
  const r = await f(`https://api.hetzner.cloud/v1/servers?label_selector=${SERVER_LABEL}%3D1`, { headers: { Authorization: `Bearer ${cfg.token}` } });
  if (!r.ok) throw new Error(`hetzner list ${r.status}`);
  return ((await r.json()) as { servers: HServer[] }).servers;
}

export async function createServer(cfg: Config, userData: string, name: string, f: Fetch = fetch): Promise<HServer> {
  const body: Record<string, unknown> = {
    name,
    server_type: cfg.serverType,
    location: cfg.location,
    image: cfg.image,
    user_data: userData,
    start_after_create: true,
    labels: { [SERVER_LABEL]: "1" },
  };
  if (cfg.firewallId) body.firewalls = [{ firewall: cfg.firewallId }];
  if (cfg.sshKey) body.ssh_keys = [cfg.sshKey];
  const r = await f("https://api.hetzner.cloud/v1/servers", { method: "POST", headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`hetzner create ${r.status}`);
  return ((await r.json()) as { server: HServer }).server;
}

export async function deleteServer(cfg: Config, id: number, f: Fetch = fetch): Promise<void> {
  const r = await f(`https://api.hetzner.cloud/v1/servers/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${cfg.token}` } });
  if (!r.ok) throw new Error(`hetzner delete ${r.status}`);
}

export async function mergeQueue(cfg: Config, ghToken: string, f: Fetch = fetch): Promise<QueueEntry[]> {
  const [owner, name] = cfg.repo.split("/");
  const query = `query($o:String!,$n:String!){repository(owner:$o,name:$n){mergeQueue(branch:"main"){entries(first:100){nodes{enqueuedAt}}}}}`;
  const r = await f("https://api.github.com/graphql", { method: "POST", headers: { Authorization: `Bearer ${ghToken}` }, body: JSON.stringify({ query, variables: { o: owner, n: name } }) });
  if (!r.ok) throw new Error(`github queue ${r.status}`);
  const j = (await r.json()) as { data?: { repository?: { mergeQueue?: { entries?: { nodes: QueueEntry[] } } | null } } };
  return j.data?.repository?.mergeQueue?.entries?.nodes ?? [];
}

export async function runnerToken(cfg: Config, ghToken: string, kind: "registration-token" | "remove-token", f: Fetch = fetch): Promise<string> {
  const r = await f(`https://api.github.com/repos/${cfg.repo}/actions/runners/${kind}`, { method: "POST", headers: { Authorization: `Bearer ${ghToken}` } });
  if (!r.ok) throw new Error(`github ${kind} ${r.status}`);
  return ((await r.json()) as { token: string }).token;
}

function readLedger(path: string): Ledger {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Ledger) : { servers: [] };
}

export async function tick(cfg: Config, ghToken: string, now = Date.now(), dryRun = false): Promise<Action> {
  const ledger = readLedger(cfg.statePath);
  const servers = await listServers(cfg);
  // A server gone from the API closes its open ledger entry (deleted by hand or by us).
  for (const e of ledger.servers) if (e.end === null && !servers.some((s) => s.id === e.id)) e.end = now;
  const action = decide({ queue: await mergeQueue(cfg, ghToken), servers, ledger, now, cfg });
  if (!dryRun) {
    if (action.kind === "create") {
      const ud = cloudInit(cfg, await runnerToken(cfg, ghToken, "registration-token"), await runnerToken(cfg, ghToken, "remove-token"));
      const s = await createServer(cfg, ud, `ci-dynamic-${now}`);
      ledger.servers.push({ id: s.id, start: now, end: null });
    } else if (action.kind === "delete") {
      await deleteServer(cfg, action.id);
      const e = ledger.servers.find((x) => x.id === action.id && x.end === null);
      if (e) e.end = now;
    }
    writeFileSync(cfg.statePath, JSON.stringify(ledger, null, 2));
  }
  return action;
}

if (import.meta.main) {
  const ghToken = process.env.GH_TOKEN;
  if (!ghToken) throw new Error("missing GH_TOKEN");
  const a = await tick(configFromEnv(), ghToken, Date.now(), process.argv.includes("--dry-run"));
  console.log(JSON.stringify(a));
}
