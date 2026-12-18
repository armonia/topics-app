/**
 * The in-server free router over HTTP, OpenAI-compatible:
 *
 *   POST /api/providers/endpoints/free-router/v1/chat/completions
 *   GET  /api/providers/endpoints/free-router/v1/models
 *   GET  /api/providers/endpoints/free-router/v1/usage
 *
 * Point the `free-router` endpoint in Settings (and jcode's OpenAI-compatible
 * base) at `<server>/api/providers/endpoints/free-router/v1` and `free-auto`
 * runs here instead of on the standalone router. Nothing switches over on its
 * own: until somebody repoints the endpoint, the standalone one keeps serving.
 */
import { createFreeRouter, type FreeRouter } from "../providers/free-router/router";
import { createFreeUsageStore } from "../providers/free-router/usage";
import { importFreeKeysFromKeychain } from "../providers/free-router/keychain-import";
import { readFreeCredentials } from "../providers/free-router/key-store";
import { FREE_ENDPOINT_ID } from "../../shared/free-models";

export const FREE_ROUTER_PATH = `/api/providers/endpoints/${FREE_ENDPOINT_ID}/v1`;

let shared: FreeRouter | null = null;

/** The router of this server: one bench and one usage table for every caller. */
export function sharedFreeRouter(): FreeRouter {
  shared ??= createFreeRouter({
    usage: createFreeUsageStore(),
    credential: (name) => readFreeCredentials()[name],
    log: (line) => console.log(`[free-router] ${line}`),
  });
  return shared;
}

/** True when an endpoint base URL is this server's own router rather than an external one. */
export function isInServerFreeRouter(baseUrl: string): boolean {
  return baseUrl.replace(/\/+$/, "").endsWith(FREE_ROUTER_PATH);
}

export async function handleFreeRouterRequest(
  req: Request,
  pathname: string,
  method: string,
  json: (body: unknown, status?: number) => Response,
  router: () => FreeRouter = sharedFreeRouter,
): Promise<Response | null> {
  if (!pathname.startsWith(`${FREE_ROUTER_PATH}/`)) return null;
  const rest = pathname.slice(FREE_ROUTER_PATH.length).replace(/\/+$/, "");
  if (method === "GET" && rest === "/models") return json(router().models());
  if (method === "GET" && rest === "/usage") return json(router().usageReport());
  if (method === "POST" && rest === "/import-keys") {
    const body = (await req.json().catch(() => null)) as { cloudflareAccount?: string } | null;
    return json(importFreeKeysFromKeychain({ cloudflareAccount: body?.cloudflareAccount }));
  }
  if (method === "POST" && rest === "/chat/completions") {
    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: { message: "invalid JSON" } }, 400);
    }
    return router().chat(body as Record<string, unknown>);
  }
  return json({ error: { message: "not found" } }, 404);
}
