/**
 * Routes: this machine RECEIVES the primary (track T4 of
 * `openspec/changes/nodo-principale-a-mano`). They run on the node, called by
 * the primary that is handing itself over.
 *
 *   PUT  /api/nodes/primary/incoming?name=<bundle name>&offset=<n>   one chunk of one file
 *   POST /api/nodes/primary/commit                                  the manifest: verify, then restart
 *
 * Nothing is swapped here: the files are staged under the state dir, the commit
 * checks every hash, the DB integrity and the row counts, writes the manifest
 * and restarts this server; the boot puts the DB in place before opening it.
 *
 * WHO: only the device of the primary holding this node's channel. The bundle
 * replaces this machine's whole DB, so not the owner from a browser, not
 * another paired server, not a delegated credential. No channel, no switch.
 */
import { hostname } from "node:os";
import type { AppContext, RouteHandler } from "../types";
import { getPrimaryRole, guardNodesCall } from "../../scripts/lib/db/primary-role";
import {
  clearRestoreStatus, commitIncoming, confirmsRestore, discardIncoming, isSafeBundleName, namesAlreadyCopied, readRestoreStatus, writeIncomingChunk,
  type ReceiveChecks, type SwitchManifest,
} from "../lib/primary-switch";
import { leaseRefusal } from "../lib/primary-lease-store";

export const NODE_PRIMARY_INCOMING_PATH = "/api/nodes/primary/incoming";
export const NODE_PRIMARY_COMMIT_PATH = "/api/nodes/primary/commit";
/** POST {files}: which of them this node already holds pre-copied with the same size and hash. */
export const NODE_PRIMARY_HAVE_PATH = "/api/nodes/primary/have";
/**
 * GET: where the restore of the last commit stands. POST: drop a restore that
 * failed, so the sender can stay the primary. Both answer only to the one-time
 * secret of that commit (`PRIMARY_CONFIRM_HEADER`), never to a device: after
 * the restore this server runs on the sender's DB, where the sender's node
 * credential does not exist. Without the right secret the path does not exist (404).
 */
export const NODE_PRIMARY_CONFIRM_PATH = "/api/nodes/primary/confirm";
export const PRIMARY_CONFIRM_HEADER = "x-topics-switch-confirm";

/** The one path of the node surface that authenticates itself, like the billing webhook: the access gate lets it through. */
export function isPrimaryConfirmPath(pathname: string): boolean {
  return pathname === NODE_PRIMARY_CONFIRM_PATH;
}

export interface NodePrimaryDeps {
  stateDir: string;
  hostname?: () => string;
  /** Restarts this server once the commit answer is on its way. */
  restart: () => void;
  /** This computer's folders and replica, checked before a commit is given. */
  receive: ReceiveChecks;
  /** Where the lease settings are read (default `process.env`): with the lease on, no bundle is received. */
  env?: NodeJS.ProcessEnv;
}

type RequestIdentity = ReturnType<NonNullable<AppContext["requestIdentity"]>>;

export function authorizePrimaryReceive(identity: RequestIdentity): { error: string; code: string } | null {
  if (identity?.delegatedAuthorizationId) return { error: "a delegated credential cannot move the primary", code: "delegated_scope" };
  const channel = getPrimaryRole()?.channel() ?? null;
  if (!channel) return { error: "this machine has no primary channel: nobody may hand it the primary", code: "no_channel" };
  if (!identity?.deviceId || identity.deviceId !== channel.deviceId) {
    return { error: "only the primary holding this node's channel may hand it the primary", code: "not_channel" };
  }
  return null;
}

export function createNodePrimaryRouter(ctx: AppContext, deps: NodePrimaryDeps): RouteHandler {
  const { json, readJSON } = ctx;
  const host = deps.hostname ?? hostname;

  function answerConfirm(req: Request, method: string): Response {
    const status = readRestoreStatus(deps.receive.appDataDir);
    const secret = req.headers.get(PRIMARY_CONFIRM_HEADER) ?? "";
    if (!status || !secret || !confirmsRestore(status, secret)) return json({ error: "not found" }, 404);
    if (method === "GET") {
      const role = getPrimaryRole();
      const primary = status.state === "restored" && (role ? role.isPrimary() && role.epoch() === status.epoch : true);
      return json({ state: status.state, epoch: status.epoch, primary, ...(status.error ? { error: status.error } : {}), ...(status.warning ? { warning: status.warning } : {}) });
    }
    if (method !== "POST") return json({ error: "method not allowed" }, 405);
    // Only a restore that failed is dropped: one still pending may yet succeed at the next boot.
    if (status.state !== "failed") return json({ error: `the restore is ${status.state}`, code: "not_failed" }, 409);
    discardIncoming(deps.stateDir);
    clearRestoreStatus(deps.receive.appDataDir);
    console.warn(`[primary] the sender dropped the failed restore of epoch ${status.epoch}: it stays the primary`);
    return json({ ok: true });
  }

  return async function nodePrimaryRouter(req, url, pathname, method) {
    if (isPrimaryConfirmPath(pathname)) return answerConfirm(req, method);
    if (pathname !== NODE_PRIMARY_INCOMING_PATH && pathname !== NODE_PRIMARY_COMMIT_PATH && pathname !== NODE_PRIMARY_HAVE_PATH) return null;
    const identity = ctx.requestIdentity?.(req) ?? null;
    const denied = authorizePrimaryReceive(identity);
    if (denied) return json(denied, 403);
    // A switch bundle moves the primary around the lease: refused before anything is staged or adopted.
    const leaseOn = leaseRefusal(deps.env);
    if (leaseOn) return json(leaseOn, 409);
    const stale = guardNodesCall(req, identity);
    if (stale) return stale;

    if (pathname === NODE_PRIMARY_HAVE_PATH) {
      if (method !== "POST") return json({ error: "method not allowed" }, 405);
      const body = await readJSON(req) as { files?: SwitchManifest["files"] };
      if (!Array.isArray(body?.files)) return json({ error: "files must be a list", code: "invalid_input" }, 400);
      return json({ have: await namesAlreadyCopied(deps.stateDir, body.files, deps.receive) });
    }

    if (pathname === NODE_PRIMARY_INCOMING_PATH) {
      if (method !== "PUT") return json({ error: "method not allowed" }, 405);
      const name = url.searchParams.get("name") ?? "";
      const offset = Number(url.searchParams.get("offset") ?? "");
      if (!isSafeBundleName(name)) return json({ error: "refused bundle name", code: "invalid_input" }, 400);
      if (!Number.isInteger(offset) || offset < 0) return json({ error: "offset must be a whole number", code: "invalid_input" }, 400);
      try {
        const size = writeIncomingChunk(deps.stateDir, name, offset, new Uint8Array(await req.arrayBuffer()));
        return json({ ok: true, size });
      } catch (err) {
        // A chunk out of order means the sender gave up or started over: nothing staged is kept.
        discardIncoming(deps.stateDir);
        return json({ error: err instanceof Error ? err.message : String(err), code: "invalid_chunk" }, 400);
      }
    }

    if (method !== "POST") return json({ error: "method not allowed" }, 405);
    const manifest = await readJSON(req) as SwitchManifest;
    const verdict = await commitIncoming(deps.stateDir, manifest, { hostname: host(), epoch: getPrimaryRole()?.epoch() ?? 0, receive: deps.receive });
    if (!verdict.ok) {
      // A refused bundle is never committed later: its secrets leave the disk now.
      discardIncoming(deps.stateDir);
      return json({ error: verdict.error, code: verdict.code }, 409);
    }
    console.warn(`[primary] committed the primary at epoch ${manifest.epoch} from ${manifest.fromMachineId}: restarting to restore it`);
    deps.restart();
    return json({ ok: true, counts: verdict.counts });
  };
}
