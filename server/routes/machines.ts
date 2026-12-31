/**
 * Routes — `/api/machines` (Phase D · migration 020)
 *
 * Plus the pairing of a NODE (MACHINE-02): `POST /api/machines/pair` opens the
 * handshake against the node's own `/api/auth/pair/*`, `GET
 * /api/machines/pair/:id` polls it once. The `claim` that can withdraw the
 * token and the token itself live only in this process: the client gets the
 * code to read out loud and, at the end, the `machines` row.
 */
import { parseOffloadConfig } from "../../scripts/offload-broker-core";
import { hostname as osHostname } from "node:os";
import type { AppContext, RouteHandler } from "../types";
import type { OutboundType } from "../../shared/ws-outbound";
import { MachineInUseError } from "../services/machine-store";
import {
  createNodeClient, isNodeError, normalizeNodeBaseUrl, readDelegatedNodeToken, removeDelegatedNodeToken,
  writeDelegatedNodeToken, writeNodeToken,
  type NodeClient, type NodeFailureReason,
} from "../services/node-client";
import { SERVER_VERSION } from "../ws-capabilities";
import { actingPersonId } from "../../scripts/lib/orgs";
import { normalizeRepositoryKey } from "../lib/delegated-agent-start";
import { canonicalProjectIdentity } from "../lib/project-identity";
import { createDelegatedRevocationRetry, type DelegatedRevocationRetry } from "../services/delegated-revocation-retry";
import { SPAWN_TIMEOUT, spawnBounded } from "../../scripts/lib/git/bounded-spawn";
import { mintModelToken, revokeModelToken } from "../services/model-proxy";
import { stripCtrl } from "../lib/strip-ctrl";
import { isCloudBaseUrl } from "../providers/claude-cloud/node";
import { readCloudCapacity } from "../providers/claude-cloud/capacity";
import { CLOUD_SLOTS_CEILING } from "../providers/claude-cloud/slots";
import { createMachinesOverviewRoute } from "./machines-overview";
import { handlePrimaryHold } from "./primary-hold";
import { createMachineSecurityRoute } from "./machine-security";
import { createMachineHealthRoute } from "./machine-health";
import { MACHINES_HEALTH_FILE, sharedToolingDir } from "../boot/machine-health";
import { join } from "node:path";
import { getPrimaryRole } from "../../scripts/lib/db/primary-role";

const NAME_MAX = 200;
/** Most cards a person may declare on a paired computer. */
const NODE_DECLARED_SLOTS_MAX = 8;

interface DelegatedOriginRequestRow {
  id: string;
  base_url: string;
  remote_request_id: string;
  claim_secret: string;
  machine_id: string;
  capability_id: string | null;
  purpose: "catalog" | "authorization";
  repository_key: string;
  origin_person_id: string | null;
  origin_device_id: string;
  model: string;
  effort: string;
  max_duration_minutes: number;
  state: string;
  authorization_id: string | null;
  models_json: string | null;
  expires_at: number;
  code: string;
}

interface AgentStartCapabilityRow {
  recipient_kind: "person" | "device" | "org";
  recipient_id: string;
  repository_key: string;
  model: string;
  effort: string;
  max_duration_minutes: number;
}

/** Revoke the origin half immediately and persist a node-side retry. */
export async function revokeRemoteDelegatedCapability(ctx: AppContext, capabilityId: string): Promise<void> {
  const rows = ctx.db.query(`SELECT id,base_url,remote_request_id,claim_secret,machine_id
    FROM delegated_node_requests WHERE direction='origin' AND purpose='authorization'
      AND capability_id=? AND state NOT IN ('revoked','denied','expired')`).all(capabilityId) as DelegatedOriginRequestRow[];
  if (!rows.length) return;
  const client = ctx.nodeClient ?? createNodeClient({
    fetch: (input, init) => fetch(input, init), now: () => Date.now(),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    version: SERVER_VERSION, hostname: osHostname(),
  });
  const retry = createDelegatedRevocationRetry({ db: ctx.db, nodeClient: client });
  for (const row of rows) {
    ctx.db.query("UPDATE delegated_node_requests SET state='revoked',revoke_pending=1,updated_at=? WHERE id=?")
      .run(Date.now(), row.id);
    removeDelegatedNodeToken(ctx.STATE_DIR, row.machine_id, capabilityId);
    await retry.tick({ requestId: row.id, force: true });
  }
}

/** What this process remembers about a handshake in flight. None of it goes to the client. */
interface PendingNodePairing {
  requestId: string;
  claim: string;
  baseUrl: string;
  expiresAt: number;
}

/**
 * The node answered, and it said no (or nothing). 502 for every upstream
 * failure: the client is not the one being refused, the node is refusing US,
 * and a 401/403 passed through would make the client open ITS OWN pairing
 * screen. The `code` carries the declared reason (see `NodeFailureReason`).
 */
const UPSTREAM_STATUS: Record<NodeFailureReason, number> = {
  unreachable: 502,
  tls_untrusted: 502,
  host_not_allowed: 502,
  unauthorized: 502,
  no_such_repo: 502,
  branch_unreachable: 502,
  payload_too_large: 502,
  rejected: 502,
  model_rejected: 502,
  paused: 409,
  blocked_copy: 502,
  not_found: 502,
  server_error: 502,
};

export function createMachinesRouter(ctx: AppContext, opts: { revocations?: DelegatedRevocationRetry } = {}): RouteHandler {
  const { json, readJSON, matchRoute, errorResponse, machineStore, broadcastToAll } = ctx;
  const emit = (type: OutboundType, machine: unknown) =>
    broadcastToAll({ type, machine, payload_version: 1 });

  const nodeClient: NodeClient = ctx.nodeClient ?? createNodeClient({
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    wait: (ms) => new Promise((r) => setTimeout(r, ms)),
    version: SERVER_VERSION,
    hostname: osHostname(),
  });
  const revocations = opts.revocations ?? createDelegatedRevocationRetry({ db: ctx.db, nodeClient });

  const pendingHandshakes = new Map<string, PendingNodePairing>();
  const installationOwner = (req: Request): string | null => {
    const identity = ctx.requestIdentity?.(req) ?? null;
    if (!identity) {
      return (ctx.db.query("SELECT person_id FROM installation_owners ORDER BY is_default DESC LIMIT 1").get() as
        | { person_id: string } | null)?.person_id ?? null;
    }
    if (identity.role !== "owner" || !identity.deviceId) return null;
    const personId = actingPersonId(ctx.db as never, identity.deviceId);
    return personId && ctx.db.query("SELECT 1 FROM installation_owners WHERE person_id=?").get(personId) ? personId : null;
  };
  const repositoryKeyOf = async (projectId: string): Promise<string | null> => {
    const identity = canonicalProjectIdentity(ctx.db, projectId);
    const project = ctx.projectStore.get(identity.storeId) ?? null;
    if (!project) return null;
    const proc = spawnBounded(["git", "-C", project.path, "remote", "get-url", "origin"], { stdout: "pipe", stderr: "ignore", timeoutMs: SPAWN_TIMEOUT.query });
    const output = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? normalizeRepositoryKey(output) : null;
  };
  const sweepHandshakes = () => {
    const now = Date.now();
    for (const [id, p] of pendingHandshakes) if (p.expiresAt <= now) pendingHandshakes.delete(id);
  };

  const nodeFailure = (err: unknown): Response | null => {
    if (!isNodeError(err)) return null;
    return json({ error: err.message, code: err.reason }, UPSTREAM_STATUS[err.reason]);
  };

  const overviewRoute = createMachinesOverviewRoute(ctx);
  const securityRoute = createMachineSecurityRoute(ctx.APP_DATA_DIR);
  const healthRoute = createMachineHealthRoute(join(sharedToolingDir(), MACHINES_HEALTH_FILE));

  return async function machinesRouter(req, _url, pathname, method) {
    const overviewAnswer = await overviewRoute(req, _url, pathname, method);
    if (overviewAnswer) return overviewAnswer;
    const securityAnswer = await securityRoute(req, _url, pathname, method);
    if (securityAnswer) return securityAnswer;
    const healthAnswer = await healthRoute(req, _url, pathname, method);
    if (healthAnswer) return healthAnswer;
    if (pathname === "/api/machines/delegated-requests" && method === "POST") {
      const owner = installationOwner(req);
      if (!owner) return json({ error: "installation owner required", code: "owner_required" }, 403);
      const body = await readJSON(req) as Record<string, unknown> | null;
      const purpose = body?.purpose === "catalog" ? "catalog" : "authorization";
      const machineId = stripCtrl(body?.machineId);
      const capabilityId = stripCtrl(body?.capabilityId);
      if (!machineId || (purpose === "authorization" && !capabilityId)) {
        return json({ error: purpose === "catalog" ? "machineId required" : "machineId and capabilityId required", code: "invalid_input" }, 400);
      }
      const machine = machineStore.get(machineId);
      if (!machine?.baseUrl) return json({ error: "remote machine not found", code: "machine_not_found" }, 404);
      if (purpose === "catalog") {
        const projectId = stripCtrl(body?.projectId);
        const repositoryKey = projectId ? await repositoryKeyOf(projectId) : null;
        if (!projectId || !repositoryKey) return json({ error: "project repository unresolved", code: "repository_unresolved" }, 409);
        try {
          const opened = await nodeClient.openDelegatedRequest(machine.baseUrl, {
            purpose: "catalog", repositoryKey, originMachineId: machineStore.getLocal()?.id ?? "",
          });
          const now = Date.now();
          const id = crypto.randomUUID();
          ctx.db.query(`INSERT INTO delegated_node_requests
            (id,direction,purpose,remote_request_id,claim_secret,code,state,machine_id,base_url,repository_key,
             origin_device_id,expires_at,created_at,updated_at)
            VALUES (?,'origin','catalog',?,?,?,'pending',?,?,?,?,?,?,?)`).run(
            id, opened.requestId, opened.claim, opened.code, machineId, machine.baseUrl, repositoryKey,
            "catalog", now + opened.expiresInMs, now, now,
          );
          return json({ request: { id, purpose, code: opened.code, state: "pending", expiresAt: now + opened.expiresInMs } }, 201);
        } catch (err) {
          const answered = nodeFailure(err);
          if (answered) return answered;
          throw err;
        }
      }
      const capability = ctx.db.query(`SELECT * FROM agent_start_capabilities
        WHERE id=? AND machine_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)`)
        .get(capabilityId, machineId, Date.now()) as AgentStartCapabilityRow | null;
      if (!capability) return json({ error: "capability not found", code: "not_found" }, 404);
      const existing = ctx.db.query(`SELECT id FROM delegated_node_requests
        WHERE direction='origin' AND capability_id=? AND state IN ('pending','approved','active') ORDER BY created_at DESC LIMIT 1`)
        .get(capabilityId) as { id: string } | null;
      if (existing) return json({ error: "request already exists", code: "already_exists", requestId: existing.id }, 409);
      const localMachine = machineStore.upsertLocal();
      try {
        const opened = await nodeClient.openDelegatedRequest(machine.baseUrl, {
          purpose: "authorization",
          capabilityId: capabilityId!,
          subjectPersonId: capability.recipient_kind === "person" ? capability.recipient_id : null,
          subjectDeviceId: capability.recipient_kind === "device" ? capability.recipient_id : `cap-${capabilityId}`,
          machineId,
          repositoryKey: capability.repository_key,
          model: capability.model,
          effort: capability.effort,
          maxDurationMinutes: capability.max_duration_minutes,
          maxAttempts: 1,
          fanout: 1,
          originPersonId: capability.recipient_kind === "person" ? capability.recipient_id : null,
          originDeviceId: capability.recipient_kind === "device" ? capability.recipient_id : `cap-${capabilityId}`,
          originMachineId: localMachine.id,
        });
        const now = Date.now();
        const id = crypto.randomUUID();
        ctx.db.query(`INSERT INTO delegated_node_requests
          (id,direction,purpose,remote_request_id,claim_secret,code,state,machine_id,base_url,capability_id,repository_key,
           origin_person_id,origin_device_id,model,effort,max_duration_minutes,expires_at,created_at,updated_at)
          VALUES (?,'origin','authorization',?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          id, opened.requestId, opened.claim, opened.code, machineId, machine.baseUrl, capabilityId,
          capability.repository_key, capability.recipient_kind === "person" ? capability.recipient_id : null,
          capability.recipient_kind === "device" ? capability.recipient_id : `cap-${capabilityId}`,
          capability.model, capability.effort, capability.max_duration_minutes,
          now + opened.expiresInMs, now, now,
        );
        return json({ request: { id, code: opened.code, state: "pending", expiresAt: now + opened.expiresInMs } }, 201);
      } catch (err) {
        const answered = nodeFailure(err);
        if (answered) return answered;
        throw err;
      }
    }

    if (pathname === "/api/machines/delegated-requests" && method === "GET") {
      if (!installationOwner(req)) return json({ error: "installation owner required", code: "owner_required" }, 403);
      await revocations.tick();
      const requests = ctx.db.query(`SELECT id,purpose,code,state,machine_id AS machineId,capability_id AS capabilityId,
        repository_key AS repositoryKey,expires_at AS expiresAt,revoke_pending AS revokePending,last_error AS lastError
        FROM delegated_node_requests WHERE direction='origin' ORDER BY created_at DESC`).all();
      return json({ requests });
    }

    const reissue = matchRoute(pathname, "/api/machines/delegated-requests/:id/reissue");
    if (reissue && method === "POST") {
      if (!installationOwner(req)) return json({ error: "installation owner required", code: "owner_required" }, 403);
      const row = ctx.db.query("SELECT * FROM delegated_node_requests WHERE id=? AND direction='origin'").get(reissue.id) as DelegatedOriginRequestRow | null;
      if (!row) return json({ error: "request not found", code: "not_found" }, 404);
      const token = row.capability_id
        ? readDelegatedNodeToken(ctx.STATE_DIR, row.machine_id, row.capability_id)
        : null;
      try {
        await nodeClient.revokeDelegatedRequest({
          baseUrl: row.base_url, requestId: row.remote_request_id, token: token ?? undefined,
          capabilityId: row.capability_id ?? undefined, claim: row.claim_secret,
        });
      } catch { /* New approval replaces the same capability atomically on the node. */ }
      if (row.capability_id) removeDelegatedNodeToken(ctx.STATE_DIR, row.machine_id, row.capability_id);
      try {
        const opened = await nodeClient.openDelegatedRequest(row.base_url, row.purpose === "catalog" ? {
          purpose: "catalog",
          repositoryKey: row.repository_key,
          originMachineId: machineStore.getLocal()?.id ?? "",
        } : {
          purpose: "authorization",
          capabilityId: row.capability_id!,
          subjectPersonId: row.origin_person_id,
          subjectDeviceId: row.origin_device_id,
          machineId: row.machine_id,
          repositoryKey: row.repository_key,
          model: row.model,
          effort: row.effort,
          maxDurationMinutes: row.max_duration_minutes,
          maxAttempts: 1,
          fanout: 1,
          originPersonId: row.origin_person_id,
          originDeviceId: row.origin_device_id,
          originMachineId: machineStore.getLocal()?.id ?? "",
        });
        const now = Date.now();
        ctx.db.query(`UPDATE delegated_node_requests SET remote_request_id=?,claim_secret=?,code=?,state='pending',
          authorization_id=NULL,expires_at=?,updated_at=?,revoke_pending=0,last_error=NULL WHERE id=?`).run(
          opened.requestId, opened.claim, opened.code, now + opened.expiresInMs, now, row.id,
        );
        return json({ request: { id: row.id, code: opened.code, state: "pending", expiresAt: now + opened.expiresInMs } });
      } catch (err) {
        const answered = nodeFailure(err);
        if (answered) return answered;
        throw err;
      }
    }

    const delegated = matchRoute(pathname, "/api/machines/delegated-requests/:id");
    if (delegated && (method === "GET" || method === "DELETE")) {
      if (!installationOwner(req)) return json({ error: "installation owner required", code: "owner_required" }, 403);
      const row = ctx.db.query("SELECT * FROM delegated_node_requests WHERE id=? AND direction='origin'").get(delegated.id) as DelegatedOriginRequestRow | null;
      if (!row) return json({ error: "request not found", code: "not_found" }, 404);
      if (method === "DELETE") {
        const now = Date.now();
        ctx.db.transaction(() => {
          ctx.db.query("UPDATE agent_start_capabilities SET revoked_at=COALESCE(revoked_at,?),revoked_by_person_id=COALESCE(revoked_by_person_id,?) WHERE id=?")
            .run(now, installationOwner(req), row.capability_id);
          if (row.purpose === "catalog") {
            ctx.db.query(`UPDATE machine_delegated_model_catalogs SET revoked_at=COALESCE(revoked_at,?)
              WHERE machine_id=? AND repository_key=? AND authorization_id=?`).run(
              now, row.machine_id, row.repository_key, row.remote_request_id,
            );
          }
          ctx.db.query("UPDATE delegated_node_requests SET state='revoked',revoke_pending=1,updated_at=? WHERE id=?").run(now, row.id);
        })();
        await revocations.tick({ requestId: row.id, force: true });
        const pending = !!ctx.db.query("SELECT 1 FROM delegated_node_requests WHERE id=? AND revoke_pending=1").get(row.id);
        if (row.capability_id) removeDelegatedNodeToken(ctx.STATE_DIR, row.machine_id, row.capability_id);
        return pending
          ? json({ ok: true, remoteRevoked: false, retryPending: true }, 202)
          : json({ ok: true, remoteRevoked: true });
      }
      if (row.state === "approved" && row.authorization_id) {
        try {
          await nodeClient.acknowledgeDelegatedRequest({ baseUrl: row.base_url, requestId: row.remote_request_id, claim: row.claim_secret });
          ctx.db.transaction(() => {
            ctx.db.query(`INSERT INTO machine_repository_authorizations
              (id,machine_id,repository_key,authorized_by_person_id,authorized_at)
              VALUES (?,?,?,?,?) ON CONFLICT(machine_id,repository_key) WHERE revoked_at IS NULL DO NOTHING`)
              .run(crypto.randomUUID(), row.machine_id, row.repository_key, installationOwner(req), Date.now());
            if (row.models_json) {
              ctx.db.query(`INSERT INTO machine_delegated_model_catalogs
                (machine_id,repository_key,authorization_id,models_json,verified_at,expires_at)
                VALUES (?,?,?,?,?,?) ON CONFLICT(machine_id,repository_key) DO UPDATE SET
                  authorization_id=excluded.authorization_id,models_json=excluded.models_json,
                  verified_at=excluded.verified_at,expires_at=excluded.expires_at,revoked_at=NULL`).run(
                row.machine_id, row.repository_key, row.authorization_id, row.models_json, Date.now(), row.expires_at,
              );
            }
            ctx.db.query("UPDATE delegated_node_requests SET state='active',updated_at=? WHERE id=?").run(Date.now(), row.id);
          })();
          row.state = "active";
        } catch { /* Still safe: repository consent is absent, so dispatch remains closed. */ }
      } else if (row.state === "pending") {
        try {
          const outcome = await nodeClient.claimDelegatedRequest({ baseUrl: row.base_url, requestId: row.remote_request_id, claim: row.claim_secret });
          if (row.purpose === "catalog" && outcome.state === "approved" && outcome.models) {
            await nodeClient.acknowledgeDelegatedRequest({ baseUrl: row.base_url, requestId: row.remote_request_id, claim: row.claim_secret });
            ctx.db.transaction(() => {
              ctx.db.query(`INSERT INTO machine_delegated_model_catalogs
                (machine_id,repository_key,authorization_id,models_json,verified_at,expires_at)
                VALUES (?,?,?,?,?,?) ON CONFLICT(machine_id,repository_key) DO UPDATE SET
                  authorization_id=excluded.authorization_id,models_json=excluded.models_json,
                  verified_at=excluded.verified_at,expires_at=excluded.expires_at,revoked_at=NULL`).run(
                row.machine_id, row.repository_key, row.remote_request_id, JSON.stringify(outcome.models),
                Date.now(), outcome.expiresAt ?? row.expires_at,
              );
              ctx.db.query("UPDATE delegated_node_requests SET state='active',expires_at=?,updated_at=? WHERE id=?")
                .run(outcome.expiresAt ?? row.expires_at, Date.now(), row.id);
            })();
            row.state = "active";
            row.expires_at = outcome.expiresAt ?? row.expires_at;
          } else if (outcome.state === "approved" && outcome.token && outcome.authorizationId) {
            writeDelegatedNodeToken(ctx.STATE_DIR, row.machine_id, row.capability_id!, outcome.token);
            const authorizationId = outcome.authorizationId;
            const expiresAt = outcome.expiresAt ?? row.expires_at;
            ctx.db.transaction(() => {
              ctx.db.query("UPDATE delegated_node_requests SET state='approved',authorization_id=?,models_json=?,expires_at=?,updated_at=? WHERE id=?")
                .run(authorizationId, JSON.stringify(outcome.models ?? []) ?? "[]", expiresAt, Date.now(), row.id);
              ctx.db.query(`UPDATE agent_start_capabilities SET expires_at=CASE
                WHEN expires_at IS NULL OR expires_at>? THEN ? ELSE expires_at END WHERE id=?`)
                .run(expiresAt, expiresAt, row.capability_id);
            })();
            row.state = "approved";
          } else if (outcome.state !== "pending") {
            ctx.db.query("UPDATE delegated_node_requests SET state=?,updated_at=? WHERE id=?").run(outcome.state, Date.now(), row.id);
            row.state = outcome.state;
          }
        } catch (err) {
          return nodeFailure(err) ?? (() => { throw err; })();
        }
      }
      return json({ request: {
        id: row.id, purpose: row.purpose, capabilityId: row.capability_id, repositoryKey: row.repository_key,
        code: row.code, state: row.state, expiresAt: row.expires_at,
      } });
    }

    // The boot wait of a returning primary (track T9): before `/api/machines/:id`, which would read it as an id.
    const hold = handlePrimaryHold(req, pathname, method, ctx);
    if (hold) return hold;

    if (method === "GET" && pathname === "/api/machines") {
      // The chosen primary rides along so a menu can show who commands and since when (null on a single computer),
      // with the times as numbers: the menu never parses a date.
      // Read-only on purpose: a GET must still answer under the primary-switch fence
      // (`query_only` ON), where `upsertLocal()`'s UPDATE would throw SQLITE_READONLY.
      const state = getPrimaryRole()?.state() ?? null;
      return json({
        machines: machineStore.list().map((m) => ({
          ...m,
          lastHeartbeatMs: Date.parse(m.lastHeartbeatAt) || null,
          ...(isCloudBaseUrl(m.baseUrl) ? { cloud: readCloudCapacity(m.slots ?? null) } : {}),
        })),
        primary: state && { ...state, sinceMs: state.since ? Date.parse(state.since) || null : null },
        localMachineId: machineStore.getLocal()?.id ?? "",
      });
    }

    if (method === "POST" && pathname === "/api/machines/pair") {
      const body = await readJSON(req);
      if (!body) return errorResponse(400, "body required");
      const baseUrl = normalizeNodeBaseUrl(body.baseUrl);
      if (!baseUrl) return errorResponse(400, "baseUrl must be an http(s) URL");
      sweepHandshakes();
      try {
        const opened = await nodeClient.pairRequest(baseUrl);
        const pairingId = crypto.randomUUID();
        pendingHandshakes.set(pairingId, {
          requestId: opened.requestId,
          claim: opened.claim,
          baseUrl,
          expiresAt: Date.now() + opened.expiresInMs,
        });
        return json({ pairingId, code: opened.code, expiresInMs: opened.expiresInMs });
      } catch (err) {
        const answered = nodeFailure(err);
        if (answered) return answered;
        throw err;
      }
    }

    {
      const params = matchRoute(pathname, "/api/machines/pair/:id");
      if (params && method === "GET") {
        sweepHandshakes();
        const pending = pendingHandshakes.get(params.id);
        if (!pending) return json({ state: "expired" });
        try {
          const outcome = await nodeClient.pairWait({
            baseUrl: pending.baseUrl,
            requestId: pending.requestId,
            claim: pending.claim,
            expiresInMs: Math.max(0, pending.expiresAt - Date.now()),
            maxPolls: 1,
          });
          if (outcome.state === "pending") return json({ state: "pending" });
          pendingHandshakes.delete(params.id);
          if (outcome.state !== "approved" || !outcome.token) return json({ state: outcome.state });
          // The hostname is the row's key (UNIQUE): the node's declared name
          // is what a person recognises, the URL host is the fallback for a
          // node that did not say. Never the token: it is written to disk and
          // nowhere else.
          const nodeHost = new URL(pending.baseUrl).host;
          const name = stripCtrl(outcome.name) || nodeHost;
          // What the node calls itself lets a machine paired before it had an address be found again.
          const reportedName = await nodeClient
            .readVersion({ baseUrl: pending.baseUrl, token: outcome.token })
            .then((v) => v.hostname, () => null);
          const machine = machineStore.upsertNode({ hostname: nodeHost, name, baseUrl: pending.baseUrl, reportedHostname: reportedName });
          writeNodeToken(ctx.STATE_DIR, machine.id, outcome.token);
          emit("machine:upserted", machine);
          return json({ state: "approved", machine });
        } catch (err) {
          const answered = nodeFailure(err);
          if (answered) return answered;
          throw err;
        }
      }
    }

    {
      // The key a node's Claude CLI uses against the model proxy (see
      // services/model-proxy.ts). The plaintext is returned once, never stored.
      const modelToken = matchRoute(pathname, "/api/machines/:id/model-token");
      if (modelToken && (method === "POST" || method === "DELETE")) {
        // The OWNER ROLE, not an installation person: no audit row needs a
        // person here, and the operator script that wires the PC runs on this
        // machine's loopback, which the global gate materialises as an owner
        // with no device (types.ts `requestIdentity`). Guests are refused, as
        // on the node routes, and so is a request with no identity at all:
        // minting a credential must never rest on "nobody said who".
        const identity = ctx.requestIdentity?.(req) ?? null;
        if (!identity || identity.role !== "owner") return json({ error: "owner required", code: "owner_required" }, 403);
        const machine = machineStore.get(modelToken.id);
        if (!machine) return errorResponse(404, "Machine not found");
        if (method === "DELETE") {
          revokeModelToken(ctx.STATE_DIR, machine.id);
          return json({ ok: true });
        }
        if (!machine.baseUrl) return errorResponse(400, "Only a paired node can have a model token");
        return json({ machineId: machine.id, token: mintModelToken(ctx.STATE_DIR, machine.id) });
      }
    }

    {
      const params = matchRoute(pathname, "/api/machines/:id");
      if (params) {
        if (method === "GET") {
          const m = machineStore.get(params.id);
          if (!m) return errorResponse(404, "Machine not found");
          return json(m);
        }
        if (method === "PATCH") {
          const body = await readJSON(req);
          if (!body) return errorResponse(400, "body required");
          if (body.slots !== undefined && body.name === undefined) {
            const slots = body.slots;
            // The cloud row is not a computer: its limit goes up to what the measurement can find.
            const max = isCloudBaseUrl(machineStore.get(params.id)?.baseUrl) ? CLOUD_SLOTS_CEILING : NODE_DECLARED_SLOTS_MAX;
            if (slots !== null && (!Number.isInteger(slots) || slots < 0 || slots > max)) {
              return errorResponse(400, `slots must be an integer from 0 to ${max} (0 = draining, no new cards)`);
            }
            const declared = machineStore.setSlots(params.id, slots);
            if (!declared) return errorResponse(404, "Machine not found");
            emit("machine:updated", declared);
            return json(declared);
          }
          if (body.offloadConfig !== undefined && body.name === undefined) {
            // The broker settings (ssh target, slots, tunnel, remote commands); null switches the broker off.
            // These are shell commands the broker later runs, so only the owner may write them.
            const writer = ctx.requestIdentity?.(req) ?? null;
            if (!writer || writer.role !== "owner") return json({ error: "owner required", code: "owner_required" }, 403);
            const cfg = body.offloadConfig;
            if (cfg !== null && !parseOffloadConfig(JSON.stringify(cfg))) return errorResponse(400, "offloadConfig is not a valid broker config");
            const declared = machineStore.setOffloadConfig(params.id, cfg === null ? null : JSON.stringify(cfg));
            if (!declared) return errorResponse(404, "Machine not found");
            emit("machine:updated", declared);
            return json(declared);
          }
          if (body.offloadRoot !== undefined && body.name === undefined) {
            const cleaner = ctx.requestIdentity?.(req) ?? null;
            if (!cleaner || cleaner.role !== "owner") return json({ error: "owner required", code: "owner_required" }, 403);
            const root = body.offloadRoot;
            const afterMin = body.offloadOrphanAfterMin ?? null;
            if (root !== null && (typeof root !== "string" || !root.trim())) return errorResponse(400, "offloadRoot must be a folder path or null");
            if (root !== null && (!Number.isInteger(afterMin) || afterMin < 10)) {
              return errorResponse(400, "offloadOrphanAfterMin must be an integer of at least 10 when offloadRoot is set");
            }
            const declared = machineStore.setOffloadCleanup(params.id, root === null ? null : root.trim(), root === null ? null : afterMin);
            if (!declared) return errorResponse(404, "Machine not found");
            emit("machine:updated", declared);
            return json(declared);
          }
          const name = stripCtrl(body.name);
          if (!name) return errorResponse(400, "name required");
          if (name.length > NAME_MAX) return errorResponse(400, `name too long (max ${NAME_MAX})`);
          const m = machineStore.rename(params.id, name);
          if (!m) return errorResponse(404, "Machine not found");
          emit("machine:updated", m);
          return json(m);
        }
        if (method === "DELETE") {
          try {
            const ok = machineStore.delete(params.id);
            if (!ok) return errorResponse(404, "Machine not found");
            revokeModelToken(ctx.STATE_DIR, params.id);
            emit("machine:deleted", { id: params.id });
            return json({ ok: true });
          } catch (err: any) {
            if (err instanceof MachineInUseError) {
              return errorResponse(409, err.message);
            }
            throw err;
          }
        }
      }
    }
    return null;
  };
}
