/**
 * Streamable-HTTP face of the gateway: JSON-RPC over POST, one `Mcp-Session-Id`
 * per client. An unknown session id answers 404 / -32001, the signal on which
 * the client runs `initialize` again by itself (a server restart empties the map).
 * Answers are plain JSON, no event stream: nothing here pushes to the client.
 */
import { randomUUID } from "node:crypto";
import type { McpGateway } from "./gateway";

const PROTOCOL_VERSION = "2025-03-26";

interface RpcRequest { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

export function createGatewayHttp(gateway: McpGateway) {
  const sessions = new Set<string>();
  const rpc = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const fail = (status: number, code: number, message: string) => rpc({ jsonrpc: "2.0", error: { code, message }, id: null }, status);

  return async function handle(req: Request): Promise<Response> {
    const sid = req.headers.get("mcp-session-id");
    if (req.method === "DELETE") {
      if (!sid || !sessions.delete(sid)) return fail(404, -32001, "Session not found");
      return new Response(null, { status: 200 });
    }
    // No server-initiated stream: the spec allows 405 for GET.
    if (req.method !== "POST") return new Response(null, { status: 405 });
    let msg: RpcRequest;
    try { msg = (await req.json()) as RpcRequest; } catch { return fail(400, -32700, "Parse error"); }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return fail(400, -32600, "Invalid request");

    if (msg.method === "initialize") {
      const id = randomUUID();
      sessions.add(id);
      return rpc({
        jsonrpc: "2.0", id: msg.id ?? null,
        result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "topics-gateway", version: "1.0.0" } },
      }, 200, { "mcp-session-id": id });
    }
    if (!sid) return fail(400, -32000, "Bad Request: Mcp-Session-Id header is required");
    if (!sessions.has(sid)) return fail(404, -32001, "Session not found");
    if (msg.id === undefined || msg.id === null) return new Response(null, { status: 202 }); // notification
    const reply = (result: unknown) => rpc({ jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "ping") return reply({});
    if (msg.method === "tools/list") return reply({ tools: await gateway.listTools() });
    if (msg.method === "tools/call") {
      const name = typeof msg.params?.name === "string" ? msg.params.name : "";
      const args = msg.params?.arguments && typeof msg.params.arguments === "object" ? (msg.params.arguments as Record<string, unknown>) : {};
      return reply(await gateway.callTool(name, args));
    }
    return rpc({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  };
}
