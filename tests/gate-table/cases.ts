/**
 * The questions of the gate's truth table: one world, and every caller against
 * every road. The answers are not here: they are recorded from Bun in
 * `table.json`.
 */
import { createHash } from "node:crypto";
import { projectIdForPath } from "../../shared/board-base";

export interface World { now: number; daemonToken: string; seed: string[] }

export interface GateRequest {
  method: string;
  /** The request target as on the wire: path and query. */
  target: string;
  /** Header values as latin-1 strings, in wire order. */
  headers: Array<[string, string]>;
  peer: string | null;
  tunnel?: boolean;
  authOff?: boolean;
  allowedOrigins?: string;
}

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const DAEMON = "d".repeat(64);
const LAN = "192.168.1.20";
const LAN_HOST = "192.168.1.10:3333";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const DEVICES: Array<{ id: string; person: string | null; created?: number; seen?: number | null; revoked?: number }> = [
  { id: "owner", person: "me" },
  { id: "stale", person: "me", seen: NOW - 2 * 3_600_000 },
  { id: "never-seen", person: "me", created: NOW - DAY, seen: null },
  { id: "expired", person: "me", created: NOW - 500 * DAY, seen: NOW - 401 * DAY },
  { id: "revoked", person: "me", revoked: NOW - DAY },
  { id: "guest", person: "ann" },
  // Of the owner, but held to what is shared; and one whose choice nobody can read.
  { id: "narrowed", person: "me" },
  { id: "unreadable", person: "me" },
  { id: "org-guest", person: "bob" },
  { id: "blocked-org", person: "cid" },
  { id: "no-person", person: null },
  { id: "gone-person", person: "eve" },
  { id: "screen", person: null },
  { id: "node", person: "me" },
  // A paired server of another person: the node mark does not lift it out of the guest rules.
  { id: "guest-node", person: "ann" },
];

const BOARD = projectIdForPath("/srv/projects/shared");
/** A name outside ASCII: the hash of the board id runs over UTF-16 units. */
const BOARD_2 = projectIdForPath("C:\\work\\città 🏙\\");

const grant = (subject: string, id: string, type: string, resource: string, level = "read") =>
  `INSERT INTO grants (id, subject_type, subject_id, resource_type, resource_id, level, granted_at) VALUES ('${subject}-${resource}', '${subject.split(":")[0]}', '${id}', '${type}', '${resource}', '${level}', ${NOW - DAY})`;

const task = (id: string, project: string, preview: string | null) =>
  `INSERT INTO tasks (id, project_id, text, preview_image, created_at, updated_at) VALUES ('${id}', '${project}', 't', ${preview === null ? "NULL" : `'${preview}'`}, 'x', 'x')`;

export const world: World = {
  now: NOW,
  daemonToken: DAEMON,
  seed: [
    ...["me", "ann", "bob", "cid", "eve"].map((p) => `INSERT INTO people (id, display_name, created_at, updated_at, revoked_at) VALUES ('${p}', '${p}', 1, 1, ${p === "eve" ? NOW - DAY : "NULL"})`),
    "INSERT INTO installation_owners (person_id, added_at) VALUES ('me', 1)",
    ...["crew", "old"].map((o) => `INSERT INTO orgs (id, name, created_at, updated_at, revoked_at) VALUES ('${o}', '${o}', 1, 1, ${o === "old" ? NOW - DAY : "NULL"})`),
    "INSERT INTO org_members (org_id, person_id, joined_at, updated_at) VALUES ('crew', 'bob', 1, 1)",
    "INSERT INTO org_members (org_id, person_id, joined_at, updated_at) VALUES ('old', 'cid', 1, 1)",
    "INSERT INTO org_members (org_id, person_id, joined_at, updated_at, local_blocked_at) VALUES ('crew', 'cid', 1, 1, 5)",
    "INSERT OR REPLACE INTO principals_rev (singleton, rev) VALUES (1, 7)",
    ...DEVICES.map((d) => `INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, revoked_at, person_id) VALUES ('${d.id}', '${d.id}', '${sha(`token-${d.id}`)}', ${d.created ?? NOW - 10 * DAY}, ${d.seen === undefined ? NOW - 1000 : d.seen}, ${d.revoked ?? "NULL"}, ${d.person ? `'${d.person}'` : "NULL"})`),
    "UPDATE devices SET access = 'shared' WHERE id = 'narrowed'",
    "UPDATE devices SET access = 'whatever' WHERE id = 'unreadable'",
    "INSERT INTO screen_devices (device_id, created_at) VALUES ('screen', 1)",
    "INSERT INTO node_devices (device_id, created_at) VALUES ('node', 1), ('guest-node', 1)",
    `INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('store-1', 's', 's', '/srv/projects/shared', 'x', 'x')`,
    `INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('store-2', 'w', 'w', 'C:\\work\\città 🏙\\', 'x', 'x')`,
    task("card-own", "elsewhere", "/previews/card-own.png"),
    task("card-kept", "elsewhere", "/previews/card-kept.png"),
    task("card-in-project", BOARD, "/previews/in%project_x.png"),
    task("card-excluded", BOARD, "/previews/excluded.png"),
    task("card-by-store", "store-2", null),
    task("card by space", "elsewhere", null),
    grant("device:g", "guest", "task", "card-own"),
    grant("device:t", "guest", "topic", "topic-own"),
    grant("person:t", "ann", "topic", "topic-person"),
    grant("person:p", "ann", "project", "store-1", "edit"),
    grant("device:x", "guest", "task", "card-excluded", "deny"),
    grant("person:s", "ann", "task", "card by space"),
    grant("org:t", "crew", "topic", "topic-org"),
    grant("org:p", "crew", "project", BOARD_2),
    grant("device:o", "guest", "topic", "topic-denied", "deny"),
    grant("person:o", "ann", "topic", "topic-denied"),
    "INSERT INTO delegated_node_authorizations (id, capability_id, credential_hash, subject_device_id, machine_id, repository_key, model, effort, max_duration_minutes, authorized_by_person_id, authorized_at, expires_at) VALUES " +
      `('auth-1', 'cap-1', '${sha("token-delegated")}', 'far', 'm', 'r', 'm', 'e', 5, 'me', 1, ${NOW + DAY}), ('auth-2', 'cap-2', '${sha("token-lapsed")}', 'far', 'm', 'r', 'm', 'e', 5, 'me', 1, ${NOW - 1})`,
  ],
};

/** Peer addresses the differential run swaps in, local ones and not. */
export const PEERS = ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1", "10.0.0.7", "fe80::1", null];

type Caller = Omit<GateRequest, "method" | "target">;

const lan = (...headers: Array<[string, string]>): Caller => ({ peer: LAN, headers: [["host", LAN_HOST], ...headers] });
const device = (id: string, ...headers: Array<[string, string]>) => lan(["cookie", `topics_device=token-${id}`], ...headers);
const delegated = (token: string, capability: string) => lan(["cookie", `topics_device=token-${token}`], ["x-topics-delegated-capability", capability]);

export const callers: Record<string, Caller> = {
  local: { peer: "127.0.0.1", headers: [["host", "localhost:3333"]] },
  local6: { peer: "::1", headers: [["host", "[::1]:3333"]] },
  localMapped: { peer: "::ffff:127.0.0.1", headers: [["host", "127.0.0.1:3333"]] },
  noPeer: { peer: null, headers: [["host", LAN_HOST]] },
  stranger: lan(),
  forwarded: lan(["x-forwarded-for", "127.0.0.1"], ["x-real-ip", "127.0.0.1"]),
  unknownToken: device("nobody"),
  owner: device("owner"),
  stale: device("stale"),
  neverSeen: device("never-seen"),
  expired: device("expired"),
  revoked: device("revoked"),
  revokedWithDaemonToken: device("revoked", ["authorization", `Bearer ${DAEMON}`]),
  guest: device("guest"),
  narrowed: device("narrowed"),
  unreadable: device("unreadable"),
  orgGuest: device("org-guest"),
  blockedOrg: device("blocked-org"),
  noPerson: device("no-person"),
  gonePerson: device("gone-person"),
  screen: device("screen"),
  node: device("node"),
  guestNode: device("guest-node"),
  daemon: lan(["authorization", `Bearer ${DAEMON}`]),
  daemonBare: lan(["authorization", DAEMON]),
  daemonLower: lan(["authorization", `bearer   ${DAEMON}`]),
  daemonWrong: lan(["authorization", `Bearer ${"e".repeat(64)}`]),
  delegated: delegated("delegated", "cap-1"),
  delegatedWrongCapability: delegated("delegated", "cap-2"),
  delegatedLapsed: delegated("lapsed", "cap-2"),
  tunnel: { peer: "127.0.0.1", tunnel: true, headers: [["host", "topics.example.net"]], allowedOrigins: "https://topics.example.net" },
  tunnelOwner: { peer: "127.0.0.1", tunnel: true, headers: [["host", "topics.example.net"], ["cookie", "topics_device=token-owner"]], allowedOrigins: "https://topics.example.net" },
  tunnelGuest: { peer: "127.0.0.1", tunnel: true, headers: [["host", "topics.example.net"], ["cookie", "topics_device=token-guest"]], allowedOrigins: "https://topics.example.net" },
};

const roads: string[] = [
  // Public: outside the gate.
  "GET /", "GET /assets/index.js", "GET /api", "GET /wsx",
  // Gated roots, and preflight.
  "GET /api/topics", "POST /api/topics", "PUT /api/ui-state", "OPTIONS /api/topics", "GET /preview/etc/hosts", "GET /uploads/a.png",
  // Identity exempt, and their neighbours.
  "POST /api/auth/pair/request", "GET /api/auth/pair/status?requestId=a", "GET /api/auth/session", "GET /api/auth/pair/pending", "POST /api/auth/pair/approve",
  "POST /api/billing/webhook", "POST /api/nodes/primary/confirm", "POST /api/nodes/delegated-requests", "GET /api/nodes/delegated-requests",
  "GET /api/nodes/delegated-requests/r1/claim", "POST /api/nodes/delegated-requests/r1/ack", "DELETE /api/nodes/delegated-requests/r1", "DELETE /api/nodes/delegated-requests/r1/x",
  // Delegated runs.
  "POST /api/nodes/delegated-runs", "GET /api/nodes/delegated-runs", "GET /api/nodes/delegated-runs/r1", "DELETE /api/nodes/delegated-runs/r1", "PUT /api/nodes/delegated-runs/r1", "GET /api/nodes/delegated-runs/r1/bundle",
  // Node.
  "POST /api/nodes/runs", "GET /api/nodes/runs", "GET /api/nodes/runs/r1", "DELETE /api/nodes/runs/r1", "PATCH /api/nodes/runs/r1", "GET /api/nodes/runs/r1/bundle", "GET /api/version", "HEAD /api/version", "GET /api/providers/snapshot",
  "GET /api/system/machine-metrics", "GET /api/system/machine-security", "GET /api/system/machine-readout", "GET /api/disk-space/map", "GET /api/nodes/worktrees", "PUT /api/nodes/worktree-policy", "POST /api/nodes/worktrees/gc",
  "PUT /api/nodes/primary/incoming", "POST /api/nodes/primary/commit", "POST /api/nodes/primary/have",
  // Screen.
  "GET /api/system/screen-data", "HEAD /api/system/screen-sessions", "POST /api/system/screen-data", "GET /api/system/screen-data/x",
  // Guest: the lists, the cards, the chats, the previews.
  "GET /api/all-boards/tasks", "POST /api/all-boards/tasks", "GET /api/auth/shared", "POST /api/auth/logout", "GET /api/auth/shares", "GET /api/auth/devices",
  "GET /api/tasks/card-own", "PATCH /api/tasks/card-own", "DELETE /api/tasks/card-own", "POST /api/tasks/card-own/comments", "POST /api/tasks/card-own/run", "POST /api/tasks/card-own/stop",
  "GET /api/tasks/card-kept", "GET /api/tasks/card-in-project", "GET /api/tasks/card-excluded", "GET /api/tasks/card-by-store", "GET /api/tasks/card%20by%20space", "GET /api/tasks/card-missing", "GET /api/tasks/",
  "GET /api/tasks/%", "GET /api/tasks/%C0%AF", "GET /api/tasks/card-own%2F..%2Fcard-kept",
  "GET /api/topics/topic-own/messages", "POST /api/topics/topic-own/messages", "GET /api/topics/topic-own", "GET /api/topics/topic-own/environment", "GET /api/topics/topic-person/messages",
  "GET /api/topics/topic-org/messages", "GET /api/topics/topic-denied/messages", "GET /api/topics/topic-kept/messages", "GET /api/messages/topic-own", "GET /api/messages/topic-kept", "GET /api/messages/topic-own/../topic-kept",
  "GET /media/previews/card-own.png", "GET /media/previews/card-kept.png", "GET /media/previews/excluded.png", "GET /media/previews/in%25project_x.png", "GET /media/previews/%25", "GET /media/previews/card_own.png",
  "GET /media/previews/%2e%2e/card-own.png", "GET /media/%ZZ",
  // Sockets.
  "GET /ws", "GET /ws/terminal/t1", "GET /ws/browser/c1", "GET /ws/voice",
  // Paths a naive reader would cut differently from Bun.
  "GET /api/../ws", "GET /api/%2e%2e/assets/x", "GET /api\\topics", "GET //api/topics", "GET /api/tasks/card-own/../card-kept", "GET /api/version?x=/api/nodes/runs",
];

/** Every name a browser may send, crossed with the pages that may send it. */
const HOSTS = [
  "localhost:3333", "127.0.0.1:3333", "127.0.0.1", "[::1]:3333", "::1", "app.localhost", "LOCALHOST:3333", "localhost.:3333",
  LAN_HOST, "[fe80::1%en0]:3333", "mac.local", "mac.local.", "box.tail1234.ts.net", "topics:3333",
  "127.0.0.1.nip.io", "127.pwn.example.com", "attacker.example.com", "#local", "[::1", "", "topics.example.net", "999.1.1.1", "a.lan", "localhost, attacker.example.com",
  "[::ffff:127.0.0.1]:3333", "0x7f000001", "2130706433", "127.1", "%6cocalhost", "localhost:99999", "a/b", "user@localhost:3333", "[0:0:0:0:0:0:0:1]",
];
const ORIGINS = [
  "http://localhost:3333", "http://localhost:3332", "http://localhost:8080", "http://localhost", "https://127.0.0.1:3333", "http://[::1]:3333", "http://127.1:3333",
  `http://${LAN_HOST}`, "http://192.168.1.10", "http://mac.local:5000", "https://topics.example.net", "tauri://localhost", "http://tauri.localhost", "https://tauri.localhost",
  "https://attacker.example.com", "http://localhost.attacker.example.com", "http://localhost@attacker.example.com", "file://", "null", "", "not a url",
  "http://[::ffff:127.0.0.1]:3333", "http://[0:0:0:0:0:0:0:1]:3333", "http://0x7f000001:3333", "http://2130706433:3333", "http://%6cocalhost:3333", "http://LocalHost.:3333",
  "http://localhost:03333", "http://localhost:3333/path", "http:localhost:3333", "tauri://LOCALHOST", "http://xn--nxasmq6b.local", "http://m\u00fcnchen.local", "blob:http://localhost:3333/x",
];

/** A named question: `caller` says who asks, the other fields what is its own. */
export type Case = { name: string; caller?: string } & Partial<GateRequest>;

export function cases(): Case[] {
  const out: Case[] = [];
  const add = (name: string, request: Omit<Case, "name">) => out.push({ name, ...request });
  for (const road of roads) {
    const [method, target] = road.split(" ") as [string, string];
    for (const caller of Object.keys(callers)) add(`${caller} ${road}`, { caller, method, target });
  }
  const local = (headers: Array<[string, string]>, extra: Partial<GateRequest> = {}): GateRequest => ({ method: "GET", target: "/api/topics", peer: "127.0.0.1", headers, ...extra });
  for (const host of HOSTS) {
    add(`host ${host} read`, local([["host", host]]));
    for (const origin of ORIGINS) add(`host ${host} origin ${origin}`, local([["host", host], ["origin", origin]], { method: "POST" }));
  }
  const evil: [string, string] = ["origin", "https://attacker.example.com"];
  const shell: [string, string] = ["origin", "tauri://localhost"];
  add("no host header", local([]));
  add("no host, an origin, a write", local([["origin", "http://localhost:3333"]], { method: "POST" }));
  add("foreign origin, a read", local([["host", "localhost:3333"], evil]));
  add("foreign origin, a socket", local([["host", "localhost:3333"], evil], { target: "/ws" }));
  add("foreign origin, preflight", local([["host", "localhost:3333"], evil], { method: "OPTIONS" }));
  add("foreign origin, good cookie", { method: "POST", target: "/api/topics", ...device("owner", evil) });
  add("refusal to the desktop shell carries CORS", { method: "GET", target: "/api/topics", ...lan(shell) });
  add("allowed origin without tunnel does not open", local([["host", "topics.example.net"], ["origin", "https://other.example.net"]], { method: "POST", allowedOrigins: "https://topics.example.net, https://other.example.net" }));
  add("allowed origin through the tunnel", local([["host", "topics.example.net"], ["origin", "https://other.example.net"], ["cookie", "topics_device=token-owner"]], { method: "POST", tunnel: true, allowedOrigins: "https://topics.example.net, https://other.example.net" }));
  add("bare allowed hostname", local([["host", "topics.example.net:443"]], { allowedOrigins: "topics.example.net" }));
  add("auth off, stranger from anywhere", { method: "POST", target: "/api/topics", authOff: true, peer: LAN, headers: [["host", "attacker.example.com"], evil] });
  add("auth off, a guest keeps being a guest", { method: "GET", target: "/api/topics", authOff: true, ...device("guest") });
  add("two cookies, the first name wins", { method: "GET", target: "/api/topics", ...lan(["cookie", "topics_device=token-nobody; topics_device=token-owner"]) });
  add("two cookie headers", { method: "GET", target: "/api/topics", ...lan(["cookie", "a=1"], ["cookie", "topics_device=token-owner"]) });
  add("an empty cookie ends the search", { method: "GET", target: "/api/topics", ...lan(["cookie", "topics_device=; topics_device=token-owner"]) });
  add("spaces around the cookie", { method: "GET", target: "/api/topics", ...lan(["cookie", "x=1;  topics_device = token-owner \u00a0"]) });
  add("a cookie whose name only contains ours", { method: "GET", target: "/api/topics", ...lan(["cookie", "xtopics_device=token-owner"]) });
  add("two origins are one foreign origin", local([["host", "localhost:3333"], ["origin", "http://localhost:3333"], evil], { method: "POST" }));
  add("two authorization headers are one wrong token", { method: "GET", target: "/api/topics", ...lan(["authorization", `Bearer ${DAEMON}`], ["authorization", "Bearer x"]) });
  const server: [string, string] = ["user-agent", "Topics/2.5.0 (studio)"];
  add("an owner credential calling the run routes as a server", { method: "POST", target: "/api/nodes/runs", ...device("owner", server) });
  add("the same, elsewhere", { method: "GET", target: "/api/topics", ...device("owner", server) });
  add("a browser on the run routes stays owner", { method: "POST", target: "/api/nodes/runs", ...device("owner", ["user-agent", "Mozilla/5.0"]) });
  add("an agent that only looks like a server", { method: "POST", target: "/api/nodes/runs", ...device("owner", ["user-agent", "Topics/2.5.0 studio"]) });
  add("a guest calling the run routes as a server", { method: "POST", target: "/api/nodes/runs", ...device("guest", server) });
  return out;
}
