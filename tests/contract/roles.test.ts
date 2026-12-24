/**
 * One case per role of a paired token (owner, guest, node, screen), and the
 * revocation while a socket is open. Every device pairs and calls from the LAN
 * address: from loopback the caller is this computer, whatever cookie it holds.
 *
 * @covers RUSTSRV-01, RUSTSRV-02
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startTarget, type Target } from "./target";

let target: Target;
beforeAll(async () => { target = await startTarget(); }, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

const lanNeeded = process.env.TOPICS_CONTRACT_NO_LAN !== "1";
const json = { "content-type": "application/json" };

interface Device { id: string; cookie: string }

/** Pair from the LAN, approve on this computer, collect the cookie. */
async function pair(approval: Record<string, unknown> = {}, userAgent = "Mozilla/5.0 (iPhone; contract)", headers: Record<string, string> = {}): Promise<Device> {
  const asked = (await (await fetch(`${target.lanBase}/api/auth/pair/request`, { method: "POST", headers: { "user-agent": userAgent, ...headers } })).json()) as { requestId: string; claim: string };
  const approved = await fetch(`${target.base}/api/auth/pair/approve`, { method: "POST", headers: json, body: JSON.stringify({ requestId: asked.requestId, ...approval }) });
  expect(approved.status).toBe(200);
  const { deviceId } = (await approved.json()) as { deviceId: string };
  const status = await fetch(`${target.lanBase}/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`);
  return { id: deviceId, cookie: status.headers.getSetCookie()[0]!.split(";")[0]! };
}

const asOwner = () => pair();
const asGuest = () => pair({ personName: "Contract guest" });
const asNode = () => pair({}, "Topics/9.9.9 (contract-primary)");
/** The server that holds this node's channel: it names its machine when it pairs. */
const asPrimary = () => pair({}, "Topics/9.9.9 (contract-primary)", { "x-topics-machine-id": "contract-primary" });
const asGuestServer = () => pair({ personName: "Contract guest" }, "Topics/9.9.9 (contract-primary)");
const asScreen = () => pair({ scope: "screen" });

function call(device: Device, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(target.lanBase + path, {
    method,
    headers: { cookie: device.cookie, ...(body === undefined ? {} : json), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** `200`, or `403 guest_forbidden`: the status and the code the client acts on. */
async function verdict(device: Device, method: string, path: string, body?: unknown): Promise<string> {
  const res = await call(device, method, path, body);
  if (res.status !== 401 && res.status !== 403) {
    await res.body?.cancel();
    return String(res.status);
  }
  return `${res.status} ${((await res.json()) as { code: string }).code}`;
}

async function role(device: Device): Promise<string> {
  const session = (await (await call(device, "GET", "/api/auth/session")).json()) as { as: string; role: string };
  expect(session.as, "a paired device is never this computer").toBe("device");
  return session.role;
}

interface Live { opened: boolean; closed: Promise<number>; socket: WebSocket }

/** A socket from the LAN with the device's cookie, resolved once it opened or was refused. */
async function socketOf(device: Device, path = "/ws"): Promise<Live> {
  const socket = new WebSocket(`${target.lanBase!.replace("http", "ws")}${path}`, { headers: { cookie: device.cookie } } as unknown as string[]);
  let settle!: (code: number) => void;
  const closed = new Promise<number>((done) => { settle = done; });
  const opened = await new Promise<boolean>((done) => {
    socket.onopen = () => done(true);
    socket.onerror = () => done(false);
    socket.onclose = (event) => { done(false); settle(event.code); };
  });
  return { opened, closed, socket };
}

async function createTopic(name: string): Promise<string> {
  const res = await fetch(`${target.base}/api/topics`, { method: "POST", headers: json, body: JSON.stringify({ name }) });
  return ((await res.json()) as { id: string }).id;
}

/**
 * A terminal on this computer. The first one of a server also starts the PTY
 * bridge: on a cold machine that outlasts the route's wait, which answers 502
 * and expects the client to ask again.
 */
async function openTerminal(): Promise<string> {
  const headers = { ...json, "x-idempotency-key": crypto.randomUUID() };
  const deadline = Date.now() + 30_000;
  for (;;) {
    const res = await fetch(`${target.base}/api/terminal/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: target.home, cols: 80, rows: 24 }) });
    if (res.status === 502 && Date.now() < deadline) {
      await Bun.sleep(250);
      continue;
    }
    expect(res.status).toBe(200);
    return ((await res.json()) as { id: string }).id;
  }
}

const revoke = (device: Device) => fetch(`${target.base}/api/auth/devices/${device.id}`, { method: "DELETE" });

describe.skipIf(!lanNeeded)("owner", () => {
  test("a paired owner reads, writes, opens the socket and manages devices", async () => {
    const owner = await asOwner();
    expect(await role(owner)).toBe("owner");
    expect(await verdict(owner, "GET", "/api/topics")).toBe("200");
    expect(await verdict(owner, "POST", "/api/topics", { name: "From the phone" })).toBe("201");
    expect(await verdict(owner, "GET", "/api/auth/devices")).toBe("200");
    const live = await socketOf(owner);
    expect(live.opened).toBe(true);
    live.socket.close();
  });

  test("a foreign page cannot use the owner's cookie to write or to open the socket", async () => {
    const owner = await asOwner();
    const res = await call(owner, "POST", "/api/topics", { name: "Forged" }, { origin: "https://attacker.example.com" });
    expect(res.status).toBe(403);
    const upgrade = await call(owner, "GET", "/ws", undefined, {
      origin: "https://attacker.example.com", upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13",
    });
    expect(upgrade.status).toBe(403);
  });
});

describe.skipIf(!lanNeeded)("guest", () => {
  test("sees what was shared and nothing else, and reads only", async () => {
    const guest = await asGuest();
    expect(await role(guest)).toBe("guest");
    const shared = await createTopic("Shared with the guest");
    const kept = await createTopic("Kept");

    expect(await verdict(guest, "GET", "/api/topics")).toBe("403 guest_forbidden");
    expect(await verdict(guest, "GET", "/api/auth/devices")).toBe("403 guest_forbidden");
    expect(await verdict(guest, "GET", `/api/topics/${shared}/messages`)).toBe("403 not_shared");

    const share = await fetch(`${target.base}/api/auth/shares`, { method: "POST", headers: json, body: JSON.stringify({ resourceType: "topic", resourceId: shared, deviceId: guest.id }) });
    expect(share.status).toBe(200);

    expect(await verdict(guest, "GET", `/api/topics/${shared}/messages`)).toBe("200");
    expect(await verdict(guest, "GET", `/api/topics/${kept}/messages`)).toBe("403 not_shared");
    expect(await verdict(guest, "DELETE", `/api/topics/${shared}/messages`)).toBe("403 guest_read_only");
    expect(await verdict(guest, "GET", `/api/topics/${shared}/environment`)).toBe("403 guest_forbidden");
    expect(await verdict(guest, "POST", "/api/auth/shares", {})).toBe("403 guest_forbidden");
    const listed = (await (await call(guest, "GET", "/api/auth/shared")).json()) as { topics: Array<{ id: string }> };
    expect(listed.topics.map((t) => t.id)).toEqual([shared]);
    const live = await socketOf(guest);
    expect(live.opened).toBe(true);
    live.socket.close();
  });

  test("keeps the guest rules on the node routes", async () => {
    const guest = await asGuest();
    const server = { "user-agent": "Topics/9.9.9 (contract-primary)" };
    await (await call(guest, "GET", "/api/nodes/runs/x", undefined, server)).body?.cancel();
    expect(await role(guest)).toBe("guest");
    expect(await verdict(guest, "GET", "/api/system/machine-security")).toBe("403 guest_forbidden");
  });

  test("a server paired for another person keeps the guest rules", async () => {
    const guest = await asGuestServer();
    expect(await verdict(guest, "GET", "/api/system/machine-security")).toBe("403 guest_forbidden");
    expect(await verdict(guest, "GET", "/api/providers/snapshot")).toBe("403 guest_forbidden");
    expect(await verdict(guest, "GET", "/api/nodes/runs/x")).toBe("403 guest_forbidden");
    expect(await verdict(guest, "GET", "/api/auth/shared")).toBe("200");
  });
});

describe.skipIf(!lanNeeded)("node", () => {
  test("reaches the fleet's routes and nothing else", async () => {
    const node = await asNode();
    expect(await role(node)).toBe("node");
    expect(await verdict(node, "GET", "/api/version")).toBe("200");
    expect(await verdict(node, "GET", "/api/providers/snapshot")).toBe("200");
    expect(await verdict(node, "GET", "/api/topics")).toBe("403 node_scope");
    expect(await verdict(node, "POST", "/api/terminal/sessions", {})).toBe("403 node_scope");
    expect(await verdict(node, "POST", "/api/auth/pair/approve", { requestId: "x" })).toBe("403 node_scope");
    expect((await socketOf(node)).opened).toBe(false);
  });

  test("an owner's node stays a node, call after call and when it pairs again", async () => {
    const server = { "user-agent": "Topics/9.9.9 (contract-primary)" };
    for (let pairing = 0; pairing < 2; pairing++) {
      const node = await asPrimary();
      for (let round = 0; round < 2; round++) {
        // 404: the run does not exist, and the caller was let in to ask.
        expect((await call(node, "GET", "/api/nodes/runs/x", undefined, server)).status).toBe(404);
        expect(await verdict(node, "GET", "/api/system/machine-security")).toBe("200");
        expect(await verdict(node, "GET", "/api/topics")).toBe("403 node_scope");
        expect(await role(node)).toBe("node");
      }
    }
  });

  test("a node moved to another person follows the guest rules", async () => {
    const node = await asNode();
    expect(await verdict(node, "GET", "/api/version")).toBe("200");
    const moved = await fetch(`${target.base}/api/auth/devices/${node.id}`, { method: "PATCH", headers: json, body: JSON.stringify({ personId: null }) });
    expect(moved.status).toBe(200);
    expect(await verdict(node, "GET", "/api/version")).toBe("403 guest_forbidden");
    expect(await verdict(node, "GET", "/api/system/machine-security")).toBe("403 guest_forbidden");
  });
});

describe.skipIf(!lanNeeded)("screen", () => {
  test("reads the load screen's data and nothing else", async () => {
    const screen = await asScreen();
    expect(await role(screen)).toBe("screen");
    expect(await verdict(screen, "GET", "/api/system/screen-data")).toBe("200");
    expect(await verdict(screen, "GET", "/api/system/screen-sessions")).toBe("200");
    expect(await verdict(screen, "POST", "/api/system/screen-data", {})).toBe("403 screen_scope");
    expect(await verdict(screen, "GET", "/api/topics")).toBe("403 screen_scope");
    expect(await verdict(screen, "GET", "/api/version")).toBe("403 screen_scope");
    expect((await socketOf(screen)).opened).toBe(false);
  });
});

/** A revoked device is out of every channel at once, the already open ones included. */
describe.skipIf(!lanNeeded)("revocation while a socket is open", () => {
  const sockets = [
    { name: "owner, app socket", make: asOwner, path: async () => "/ws" },
    { name: "guest, app socket", make: asGuest, path: async () => "/ws" },
    {
      name: "owner, terminal socket",
      make: asOwner,
      path: async () => `/ws/terminal/${await openTerminal()}`,
    },
  ];
  for (const c of sockets) {
    test(c.name, async () => {
      const device = await c.make();
      const path = await c.path();
      const live = await socketOf(device, path);
      expect(live.opened).toBe(true);
      expect((await revoke(device)).status).toBe(200);
      expect(await live.closed).toBe(4003);
      expect(await verdict(device, "GET", "/api/auth/shared")).toBe("401 device_revoked");
      expect((await socketOf(device, path)).opened).toBe(false);
    }, 60_000);
  }

  test("node and screen, which hold no socket, are out on the next request", async () => {
    for (const [make, path] of [[asNode, "/api/version"], [asScreen, "/api/system/screen-data"]] as const) {
      const device = await make();
      expect(await verdict(device, "GET", path)).toBe("200");
      await revoke(device);
      expect(await verdict(device, "GET", path)).toBe("401 device_revoked");
    }
  });

  test("an owner made a guest loses the open socket and the owner's routes", async () => {
    const device = await asOwner();
    const live = await socketOf(device);
    const moved = await fetch(`${target.base}/api/auth/devices/${device.id}`, { method: "PATCH", headers: json, body: JSON.stringify({ personId: null }) });
    expect(moved.status).toBe(200);
    expect(await live.closed).toBe(4003);
    expect(await verdict(device, "GET", "/api/topics")).toBe("403 guest_forbidden");
  });
});
