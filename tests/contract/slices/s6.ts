/**
 * S6, person and settings: auth, account, people, billing, push, notifications,
 * client trace, ui state, app settings, calendar, connections and views.
 *
 * Branches that leave the machine are not exercised, and why:
 * - `POST /api/auth/account/code` and `/verify`: the good answer needs the
 *   account service (`TOPICS_ACCOUNT_URL`), which the target environment does
 *   not set. Recorded: the malformed request and the "not configured" refusal.
 * - `POST /api/billing/checkout`: the good answer opens a session at the payment
 *   provider. `POST /api/billing/webhook`: the good answer needs a webhook secret
 *   in the server environment. Recorded: the "not configured" refusals.
 * - `PATCH /api/people/:id` with a non-null GitHub login asks api.github.com:
 *   only the removal of the login and the refusals are recorded.
 * - Calendar probe: the feed is a file the server serves to itself.
 * - Connections: the commands are a stub script written in the scratch home.
 * - Push: the subscription endpoint points at a closed local port, and no case
 *   sends a push.
 *
 * For whoever owns `scripts/rust-port/map.ts`: it credits a request to the first
 * claim that matches, so nine S6 claims stay "not under contract" although they
 * have a case here. A guard of the same router shadows them: `account.ts` (four),
 * `billing.ts` (three), `auth.ts` PATCH `/api/auth/people/` and the second
 * `connections.ts` renew claim.
 *
 * `POST /api/connections` carries the mark of the interface: the Rust server
 * asks for the person there, Bun does not yet (`../divergences.test.ts`).
 *
 * Routes with no error answer of their own from this computer, so only good
 * answers are recorded: logout, device revocation (an unknown id answers ok),
 * unlinking the account, unfollow, the profile token. Refusals that need another
 * identity (guest, paired device) belong to the access-gate slice.
 *
 * State the public routes cannot produce (a linked account, a friend request
 * from someone else, a device session with a known token, a pending connection
 * request) is written straight into the data dir, the way the server stores it.
 */
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memory, type Case } from "../cases";
import type { Target } from "../target";

const NOBODY = "00000000-0000-4000-8000-000000000000";
const FIXED_VIEW = "c0c0c0c0c0c0c0c0";
const DEVICE_TOKEN = "c0".repeat(32);
const BROWSER_UA = "Mozilla/5.0 (Macintosh) Contract";
const PUSH_ENDPOINT = "https://127.0.0.1:9/push/contract";

export function cases(target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  // The names are read with a placeholder target: nothing is written then.
  const real = !!target.port;
  const stub = (name: string) => join(target.home, ".local/bin", name);
  if (real) writeFixtures(target, repo, stub);

  /** Runs SQL against the server's database, right before the case that needs it. */
  const sql = (statement: string, ...args: (string | number | null)[]) => {
    const db = new Database(join(target.dataDir, "topics.db"));
    try {
      db.run("PRAGMA busy_timeout = 5000");
      db.query(statement).run(...args);
    } finally {
      db.close();
    }
  };
  /** A case whose path is built after `seed` has run. */
  const after = (seed: () => void, c: Omit<Case, "path"> & { path: string | (() => string) }): Case => {
    const { path, ...rest } = c;
    let seeded = false;
    return Object.defineProperty({ ...rest } as Case, "path", {
      enumerable: true,
      get: () => {
        if (!seeded) seed();
        seeded = true;
        return typeof path === "function" ? path() : path;
      },
    });
  };

  const get = (name: string, path: string, extra: Partial<Case> = {}): Case =>
    ({ name, method: "GET", path, match: "value", ...extra });
  const send = (method: string) => (name: string, path: string, body?: unknown, extra: Partial<Case> = {}): Case =>
    ({ name, method, path, body, match: "value", ...extra });
  const post = send("POST");
  const patch = send("PATCH");
  const put = send("PUT");
  const del = send("DELETE");
  /** The same, for paths and bodies that name what an earlier case created. */
  const on = (method: string, name: string, path: () => string, body?: () => unknown, extra: Omit<Partial<Case>, "path" | "body"> = {}): Case =>
    later({ name, method, path, body, match: "value", ...extra });

  const me = () => kept.me!;
  const myOrg = () => kept.myOrg!;
  const firstPerson = () => kept.ada!;
  const bob = () => kept.bob!;
  const team = () => kept.team!;
  const device = () => kept.device!;

  /** The mark of the interface: with no agent credential and no key registered, the request is the person's. */
  const person = { headers: { "x-topics-action-origin": "interface" } };
  const pairing = (b: any) => `requestId=${b.requestId}&claim=${b.claim}`;

  return [
    // ── Auth: pairing, devices, agent start.
    get("who owns the installation", "/api/auth/me", {
      keep: (b) => { kept.me = b.person.id; kept.myOrg = b.org.id; },
    }),

    post("a device asks to pair, to be denied", "/api/auth/pair/request", {}, { match: "shape", headers: { "user-agent": "Mozilla/5.0 (iPhone)" }, keep: keep("denied", pairing) }),
    on("POST", "deny the pairing", () => "/api/auth/pair/deny", () => ({ requestId: new URLSearchParams(kept.denied).get("requestId") })),
    on("GET", "the denied device reads its state", () => `/api/auth/pair/status?${kept.denied}`),
    post("deny a pairing that is not there", "/api/auth/pair/deny", { requestId: NOBODY }),

    post("a device asks to pair, to be approved", "/api/auth/pair/request", {}, { match: "shape", headers: { "user-agent": "Mozilla/5.0 (Linux; Android 15) Mobile" }, keep: keep("pairing", pairing) }),
    on("POST", "approve it", () => "/api/auth/pair/approve", () => ({ requestId: new URLSearchParams(kept.pairing).get("requestId") }), { keep: keep("device", (b) => b.deviceId) }),
    on("PATCH", "rename the device", () => `/api/auth/devices/${device()}`, () => ({ name: "Contract phone" })),
    get("devices after the rename", "/api/auth/devices"),
    on("PATCH", "rename a device with no name", () => `/api/auth/devices/${device()}`, () => ({ name: "  " })),
    on("PATCH", "give the device to a person who is not there", () => `/api/auth/devices/${device()}`, () => ({ personId: NOBODY })),
    on("PATCH", "hold the device to what is shared", () => `/api/auth/devices/${device()}`, () => ({ access: "shared" })),
    get("devices after it was held", "/api/auth/devices"),
    on("PATCH", "give the device everything again", () => `/api/auth/devices/${device()}`, () => ({ access: "full" })),
    on("PATCH", "a choice that is not one", () => `/api/auth/devices/${device()}`, () => ({ access: "some" })),
    on("PATCH", "the choice of a device that is not there", () => `/api/auth/devices/${NOBODY}`, () => ({ access: "shared" })),
    on("DELETE", "revoke the device", () => `/api/auth/devices/${device()}`),
    get("devices after the revocation", "/api/auth/devices"),
    del("revoke a device that is not there", `/api/auth/devices/${NOBODY}`),

    // Leaving: the session of a paired device, seeded so that its token is known.
    after(
      () => sql(
        "INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, first_ip, revoked_at, role, person_id) VALUES (?,?,?,?,NULL,?,NULL,'owner',?)",
        "contract-session", "Contract session", createHash("sha256").update(DEVICE_TOKEN).digest("hex"), Date.now(), "127.0.0.1", me(),
      ),
      { name: "leave from a paired device", method: "POST", path: "/api/auth/logout", body: {}, match: "value", headers: { cookie: `topics_device=${DEVICE_TOKEN}` } },
    ),
    get("devices after leaving", "/api/auth/devices"),
    post("leave with no session", "/api/auth/logout", {}),

    // ── Organisations, members and the people of the address book.
    on("POST", "add Ada to the installation organisation", () => `/api/test/orgs/${myOrg()}/members`, () => ({ name: "Ada Contract" }), { keep: keep("ada", (b) => b.personId) }),
    on("POST", "add Bob to the installation organisation", () => `/api/test/orgs/${myOrg()}/members`, () => ({ name: "Bob Contract" }), { keep: keep("bob", (b) => b.personId) }),

    post("create an organisation", "/api/auth/orgs", { name: "Contract team" }, { keep: keep("team", (b) => b.id) }),
    on("PATCH", "rename the organisation", () => `/api/auth/orgs/${team()}`, () => ({ name: "Contract team renamed", logo_url: "https://example.com/logo.png" })),
    get("organisations after the rename", "/api/auth/orgs"),
    on("PATCH", "rename an organisation with an empty name", () => `/api/auth/orgs/${team()}`, () => ({ name: " " })),
    patch("rename an organisation that is not there", `/api/auth/orgs/${NOBODY}`, { name: "Nobody" }),

    on("GET", "members of the organisation", () => `/api/auth/orgs/${team()}/members`),
    on("POST", "add somebody who is already a member", () => `/api/auth/orgs/${team()}/members`, () => ({ personId: me() })),
    on("POST", "add a person with no seat left", () => `/api/auth/orgs/${team()}/members`, () => ({ personId: firstPerson() })),
    // The free plan has one seat: the second member comes from the test route.
    on("POST", "add a second member past the seats", () => `/api/test/orgs/${team()}/members`, () => ({ name: "Cleo Contract" }), { keep: keep("cleo", (b) => b.personId) }),
    on("PATCH", "promote the member", () => `/api/auth/orgs/${team()}/members`, () => ({ personId: kept.cleo, role: "admin" })),
    on("PATCH", "a role that does not exist", () => `/api/auth/orgs/${team()}/members`, () => ({ personId: kept.cleo, role: "king" })),
    on("PATCH", "demote the last owner", () => `/api/auth/orgs/${team()}/members`, () => ({ personId: me(), role: "member" })),
    on("GET", "members after the changes", () => `/api/auth/orgs/${team()}/members`),
    get("members of an organisation that is not there", `/api/auth/orgs/${NOBODY}/members`),
    on("DELETE", "remove the installation owner", () => `/api/auth/orgs/${team()}/members?personId=${me()}`),

    on("PATCH", "rename a person and set the address", () => `/api/auth/people/${firstPerson()}`, () => ({ name: "Ada Renamed", email: "ada@example.com" })),
    on("GET", "the person after the rename", () => `/api/people/${firstPerson()}`),
    on("PATCH", "rename a person with an empty name", () => `/api/auth/people/${firstPerson()}`, () => ({ name: " " })),
    on("DELETE", "delete a person who is still a member", () => `/api/auth/people/${firstPerson()}`),
    on("DELETE", "delete the installation owner", () => `/api/auth/people/${me()}`),

    // ── People: profile, privacy, follow, friendship.
    on("GET", "a person", () => `/api/people/${bob()}`),
    get("a person who is not there", `/api/people/${NOBODY}`),
    on("PATCH", "remove a GitHub login", () => `/api/people/${bob()}`, () => ({ githubLogin: null })),
    on("PATCH", "a GitHub login that is not one", () => `/api/people/${bob()}`, () => ({ githubLogin: "not a login!" })),
    on("PATCH", "a profile change with no login", () => `/api/people/${bob()}`, () => ({})),

    on("GET", "my privacy", () => `/api/people/${me()}/privacy`),
    on("PATCH", "close my stats", () => `/api/people/${me()}/privacy`, () => ({ showStats: false, unknown: true })),
    on("GET", "my privacy after the change", () => `/api/people/${me()}/privacy`),
    on("GET", "the privacy of somebody else", () => `/api/people/${bob()}/privacy`),
    on("PATCH", "change the privacy of somebody else", () => `/api/people/${bob()}/privacy`, () => ({ showStats: false })),

    on("POST", "follow a person", () => `/api/people/${firstPerson()}/follow`),
    on("GET", "their followers", () => `/api/people/${firstPerson()}/followers`),
    on("GET", "who I follow", () => `/api/people/${me()}/following`),
    on("GET", "the followed person", () => `/api/people/${firstPerson()}`),
    on("POST", "follow myself", () => `/api/people/${me()}/follow`),
    post("follow a person who is not there", `/api/people/${NOBODY}/follow`),
    on("DELETE", "unfollow", () => `/api/people/${firstPerson()}/follow`),
    on("GET", "their followers after the unfollow", () => `/api/people/${firstPerson()}/followers`),
    del("unfollow a person who is not there", `/api/people/${NOBODY}/follow`),
    get("followers of a person who is not there", `/api/people/${NOBODY}/followers`),
    get("following of a person who is not there", `/api/people/${NOBODY}/following`),
    after(
      () => sql("UPDATE people SET show_followers = 0 WHERE id = ?", bob()),
      { name: "private followers", method: "GET", path: () => `/api/people/${bob()}/followers`, match: "value" },
    ),

    get("friendships, none", "/api/friendships"),
    post("write on the friendships list", "/api/friendships", {}),
    on("POST", "ask for a friendship", () => `/api/people/${firstPerson()}/friend`),
    get("friendships with a request out", "/api/friendships"),
    on("DELETE", "withdraw the request", () => `/api/people/${firstPerson()}/friend`),
    get("friendships after the withdrawal", "/api/friendships"),
    on("POST", "ask myself for a friendship", () => `/api/people/${me()}/friend`),
    post("ask a person who is not there", `/api/people/${NOBODY}/friend`),
    after(
      () => {
        for (const from of [firstPerson(), bob()]) {
          sql("INSERT INTO friendships (requester_id, addressee_id, state, created_at, decided_at) VALUES (?,?,'pending',?,NULL)", from, me(), Date.now());
        }
      },
      { name: "friendships with two requests in", method: "GET", path: "/api/friendships", match: "value" },
    ),
    on("POST", "accept a request", () => `/api/people/${firstPerson()}/friend/accept`),
    on("POST", "decline a request", () => `/api/people/${bob()}/friend/decline`),
    get("friendships after the answers", "/api/friendships"),
    post("accept a request that is not there", `/api/people/${NOBODY}/friend/accept`),
    post("decline a request that is not there", `/api/people/${NOBODY}/friend/decline`),
    on("GET", "accept with the wrong method", () => `/api/people/${firstPerson()}/friend/accept`),

    // Leaving and deleting, once nothing else needs these people.
    on("DELETE", "remove the member", () => `/api/auth/orgs/${team()}/members?personId=${kept.cleo}`),
    on("GET", "members after the removal", () => `/api/auth/orgs/${team()}/members`),
    on("PATCH", "change the role of somebody removed", () => `/api/auth/orgs/${team()}/members`, () => ({ personId: kept.cleo, role: "admin" })),
    on("DELETE", "remove Ada from the installation organisation", () => `/api/auth/orgs/${myOrg()}/members?personId=${firstPerson()}`),
    on("DELETE", "delete the person", () => `/api/auth/people/${firstPerson()}`),
    on("DELETE", "delete the person again", () => `/api/auth/people/${firstPerson()}`),
    on("DELETE", "delete the organisation", () => `/api/auth/orgs/${team()}`),
    on("DELETE", "delete the organisation again", () => `/api/auth/orgs/${team()}`),
    on("DELETE", "delete the installation organisation", () => `/api/auth/orgs/${myOrg()}`),
    get("organisations after the deletion", "/api/auth/orgs"),

    // ── Agent start: the capability of a person to start an agent on a project.
    post("register the project", "/api/projects", { name: "contract", path: repo }, { match: "shape", keep: keep("project", (b) => b.id) }),
    get("agent start without a project", "/api/auth/agent-start-capabilities"),
    on("GET", "agent start of the project", () => agentStart(), undefined, {
      match: "shape",
      keep: (b) => { kept.machine = b.computers[0]?.id ?? ""; kept.model = b.models[0]?.id ?? "no-model"; },
    }),
    post("an incomplete capability", "/api/auth/agent-start-capabilities", { projectId: "nothing" }),
    on("POST", "a capability for a model that is not there", () => "/api/auth/agent-start-capabilities", () => capability({ model: "contract-model" })),
    on("POST", "grant a capability", () => "/api/auth/agent-start-capabilities", () => capability({}), {
      match: "shape", keep: keep("capability", (b) => b.capability?.id ?? ""),
    }),
    on("DELETE", "revoke the capability", () => `${agentStart()}&capabilityId=${kept.capability}`, undefined, { match: "shape" }),
    on("GET", "agent start after the revocation", () => agentStart(), undefined, { match: "shape" }),
    del("revoke a capability without naming it", "/api/auth/agent-start-capabilities"),

    // ── The remote account.
    get("account, not linked", "/api/auth/account"),
    post("a code for an address that is not one", "/api/auth/account/code", { email: "nope" }),
    post("a code with no account service", "/api/auth/account/code", { email: "person@example.com" }),
    post("verify without a code", "/api/auth/account/verify", { email: "person@example.com" }),
    post("verify with no account service", "/api/auth/account/verify", { email: "person@example.com", code: "000000" }),
    after(
      () => sql("UPDATE people SET remote_id = 'contract-account', email = 'person@example.com', synced_at = ? WHERE id = ?", Date.now(), me()),
      { name: "account, linked", method: "GET", path: "/api/auth/account", match: "value" },
    ),
    del("unlink the account", "/api/auth/account"),
    get("account after unlinking", "/api/auth/account"),
    del("unlink with no account", "/api/auth/account"),

    // ── Billing: nothing configured, nothing leaves.
    get("billing", "/api/billing"),
    post("checkout with billing not configured", "/api/billing/checkout", { seats: 3 }),
    get("checkout read with GET", "/api/billing/checkout"),
    post("webhook with no secret", "/api/billing/webhook", { id: "evt_contract" }),

    // ── Push subscriptions.
    post("subscribe a browser", "/api/push/subscribe", { endpoint: PUSH_ENDPOINT, keys: { p256dh: "contract-key", auth: "contract-auth" }, deviceId: "contract-browser" }, { headers: { "user-agent": BROWSER_UA } }),
    post("subscribe without keys", "/api/push/subscribe", { endpoint: PUSH_ENDPOINT }),
    post("subscribe with a body that is not JSON", "/api/push/subscribe", "{not json"),
    post("turn the device off", "/api/push/devices/prefs", { deviceId: "contract-browser", enabled: false, whenOpen: "in-app" }),
    get("push devices after the change", "/api/push/devices?deviceId=contract-browser"),
    post("preferences by endpoint", "/api/push/devices/prefs", { endpoint: PUSH_ENDPOINT, enabled: true }),
    post("preferences of a device that is not there", "/api/push/devices/prefs", { deviceId: "nobody", enabled: true }),
    post("preferences with nothing to change", "/api/push/devices/prefs", { deviceId: "contract-browser" }),
    post("preferences with a wrong value", "/api/push/devices/prefs", { deviceId: "contract-browser", whenOpen: "never" }),
    post("preferences of no device", "/api/push/devices/prefs", { enabled: true }),
    post("unsubscribe without an endpoint", "/api/push/unsubscribe", {}),
    post("unsubscribe", "/api/push/unsubscribe", { endpoint: PUSH_ENDPOINT }),
    get("push devices after unsubscribing", "/api/push/devices"),

    // ── Notifications and what has been seen.
    post("create a chat", "/api/topics", { name: "Contract attention" }, { match: "shape", keep: keep("topic", (b) => b.id) }),
    on("POST", "record a notification", () => "/api/notifications", () => notification()),
    on("POST", "record the same notification again", () => "/api/notifications", () => notification()),
    post("a notification with no title", "/api/notifications", { dedupeKey: "contract-none" }),
    post("a push asked from this computer", "/api/notifications", { title: "Alarm", dedupeKey: "contract-alarm", push: true }),
    get("notifications after recording", "/api/notifications"),
    on("POST", "mark the chat seen", () => "/api/attention/seen", () => ({ items: [{ subject: `topic:${kept.topic}`, epoch: 1, turnAt: null }] })),
    post("mark nothing seen", "/api/attention/seen", { items: [{ subject: "nothing", epoch: 1 }] }),
    get("notifications after the seen", "/api/notifications"),

    // ── Client trace: it writes the server log, so there is nothing to read back.
    post("a client trace", "/api/client-trace", { events: [{ at: 1767323045000, event: "attach", fields: { pane: "contract" } }] }, { headers: { "x-client-id": "contract-client" } }),
    post("a client trace with no events", "/api/client-trace", { events: [] }),
    post("a client trace that is too big", "/api/client-trace", "x".repeat(70 * 1024)),
    get("client trace read with GET", "/api/client-trace"),

    // ── UI state, the bulk write.
    put("write two ui state keys", "/api/ui-state", { "contract-one": { open: true }, "contract-two": { list: [1, 2] } }, { headers: { "x-client-id": "contract-client" } }),
    get("the first key after the bulk write", "/api/ui-state/contract-one"),
    get("the second key after the bulk write", "/api/ui-state/contract-two"),
    put("bulk ui state that is a list", "/api/ui-state", [1]),
    put("bulk ui state with a value that is not an object", "/api/ui-state", { "contract-one": 1 }),
    put("bulk ui state that is not JSON", "/api/ui-state", "{not json"),
    put("bulk ui state over the limit", "/api/ui-state", { "contract-big": { text: "x".repeat(300 * 1024) } }),

    // ── The token of the public profile. It is random: judged as same or other.
    post("publish the profile", "/api/app-settings/profile-token", {}, {
      keep: (b) => { kept.token = b.token; b.token = /^[A-Za-z0-9_-]{22}$/.test(b.token) ? "<token>" : b.token; },
    }),
    post("publish the profile again", "/api/app-settings/profile-token", {}, {
      keep: (b) => { b.token = b.token === kept.token ? "<same token>" : "<another token>"; },
    }),
    get("settings once published", "/api/app-settings", {
      keep: (b) => { b.settings = { profileShareToken: b.settings.profileShareToken === kept.token ? "<same token>" : b.settings.profileShareToken }; },
    }),
    del("withdraw the profile", "/api/app-settings/profile-token"),
    get("settings once withdrawn", "/api/app-settings", {
      keep: (b) => { b.settings = { profileShareToken: b.settings.profileShareToken }; },
    }),
    put("write on the token route", "/api/app-settings/profile-token", {}),

    // ── Calendar probe.
    on("POST", "probe a calendar that answers", () => "/api/calendar/probe", () => ({ url: `${target.base}/uploads/contract.ics` })),
    on("POST", "probe a calendar that is not there", () => "/api/calendar/probe", () => ({ url: `${target.base}/uploads/absent.ics` })),
    post("probe an address that is not a feed", "/api/calendar/probe", { url: "ftp://example.com/feed.ics" }),
    post("probe without an address", "/api/calendar/probe", {}),
    post("probe with a body that is not JSON", "/api/calendar/probe", "{not json"),

    // ── Connections and the requests to the person.
    post("add a connection", "/api/connections", { name: "Contract access", checkCommand: [stub("contract-ok")], renewCommand: [stub("contract-ok")], usedBy: "contract", account: "person@example.com" }, { ...person, keep: keep("connection", (b) => b.connection.id) }),
    post("add a connection without commands", "/api/connections", { name: "Incomplete" }, person),
    get("connections after adding", "/api/connections"),
    on("POST", "renew the connection", () => `/api/connections/${kept.connection}/renew`, undefined, person),
    get("connections after the renewal", "/api/connections"),
    post("renew a connection that is not there", `/api/connections/${NOBODY}/renew`, undefined, person),
    after(
      () => writeFileSync(join(target.dataDir, "connection-requests.json"), JSON.stringify(["contract-refuse", "contract-approve"].map((id) => ({
        id, connectionId: kept.connection, service: "Contract access", account: "person@example.com",
        status: "pending", createdAt: "2026-01-02T03:04:05.000Z", resolvedAt: null,
      })))),
      { name: "pending connection requests", method: "GET", path: "/api/connection-requests", match: "value" },
    ),
    post("an agent answers a request", "/api/connection-requests/contract-approve/approve", {}, { headers: { "x-agent-token": "contract" } }),
    post("an unmarked request answers", "/api/connection-requests/contract-approve/approve", {}),
    post("refuse a request", "/api/connection-requests/contract-refuse/refuse", {}, person),
    post("refuse it again", "/api/connection-requests/contract-refuse/refuse", {}, person),
    // Bun defect, recorded as it is today: this answer carries the whole row, argv
    // included (`checkCommand`, `renewCommand`), while every other connection
    // route strips them (`publicRow` in `server/routes/connections.ts`).
    post("approve a request", "/api/connection-requests/contract-approve/approve", {}, person),
    post("approve a request that is not there", "/api/connection-requests/nothing/approve", {}, person),
    get("connection requests after the answers", "/api/connection-requests"),
    on("DELETE", "remove the connection", () => `/api/connections/${kept.connection}`, undefined, person),
    del("remove a connection that is not there", `/api/connections/${NOBODY}`, undefined, person),
    get("connections after removing", "/api/connections"),

    // ── Generative views. Ids of new views are random: replaced before comparing.
    post("publish a view", "/api/sessions/contract-session/views?lang=en", viewSpec(), {
      keep: (b) => { kept.view = b.id; scrubView(b, target.base); },
    }),
    post("a view that is not valid", "/api/sessions/contract-session/views", { view: "compare" }),
    post("a view of an unknown kind", "/api/sessions/contract-session/views", { view: "pie" }),
    post("a view that is not JSON", "/api/sessions/contract-session/views", "{not json"),
    get("views after publishing", "/api/views?limit=5", {
      keep: (b) => { for (const v of b.views) if (v.id === kept.view) { v.id = "<new view>"; v.createdAt = "<now>"; } },
    }),
    get("read a view", `/api/views/${FIXED_VIEW}`),
    get("a view that is not there", "/api/views/0000000000000000"),
    get("a view as an app", `/api/views/${FIXED_VIEW}/app?lang=en`, {
      keep: (b) => { b.html = b.html.split(target.base).join("<origin>"); },
    }),
    get("an app for a view that is not there", "/api/views/0000000000000000/app"),
  ];

  function agentStart() {
    return `/api/auth/agent-start-capabilities?projectId=${kept.project}`;
  }
  function capability(change: Record<string, unknown>) {
    return { projectId: kept.project, subjectType: "person", subjectId: bob(), machineId: kept.machine, model: kept.model, effort: "low", maxDurationMinutes: 15, ...change };
  }
  function notification() {
    return { title: "Contract notification", body: "Something happened.", dedupeKey: "contract-1", targetKind: "topic", targetId: kept.topic, kind: "other" };
  }
}

function viewSpec() {
  return {
    view: "compare",
    title: "Contract view",
    options: [
      { title: "First", subtitle: "one", price: { amount: 10, currency: "EUR" } },
      { title: "Second", price: "12 EUR" },
    ],
  };
}

/** The same view as the server stores it: prices in their object form. */
function storedSpec() {
  const spec = viewSpec();
  return { ...spec, options: spec.options.map((o, i) => ({ ...o, price: { amount: i ? 12 : 10, currency: "EUR" } })) };
}

function scrubView(b: any, base: string): void {
  if (!b.id) return;
  const swap = (s: string) => s.split(b.id).join("<view>").split(base).join("<origin>");
  b.app.html = swap(b.app.html);
  b.app.uri = swap(b.app.uri);
  b.path = swap(b.path);
  b.id = "<view>";
}

/** The files the cases lean on: command stubs, a calendar feed, a stored view and a remote for the repository. */
function writeFixtures(target: Target, repo: string, stub: (name: string) => string): void {
  writeFileSync(stub("contract-ok"), "#!/bin/sh\nexit 0\n");
  chmodSync(stub("contract-ok"), 0o755);
  mkdirSync(join(target.dataDir, "uploads"), { recursive: true });
  writeFileSync(join(target.dataDir, "uploads/contract.ics"), "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:Contract\r\nEND:VCALENDAR\r\n");
  mkdirSync(join(target.dataDir, "views"), { recursive: true });
  writeFileSync(join(target.dataDir, "views", `${FIXED_VIEW}.json`), JSON.stringify({ id: FIXED_VIEW, spec: storedSpec(), createdAt: "2020-01-02T03:04:05.000Z" }));
  // Never contacted: the repository key of the project comes from the address of its remote.
  execFileSync("git", ["remote", "add", "origin", "https://example.com/contract/fixture.git"], { cwd: repo, stdio: "ignore" });
}
