/**
 * What is mounted RIGHT NOW, so nobody has to read the server's stdout.
 *
 * THE SILENCE THIS REPLACES. A globally configured MCP server can be absent for
 * four different reasons: the inheritance rule dropped it, it is in the deny
 * list, its connection failed, or the session is on the reduced profile. Until
 * this endpoint existed the only trace of any of that was one line printed on
 * the server's stdout at spawn time, which nobody reads: a missing tool was
 * indistinguishable from a bug, and people went looking in the wrong place.
 *
 * IT MOUNTS ON READ, on purpose. Asking "what is mounted?" of a fleet that was
 * never mounted has one honest answer, and it is not an empty list: opening the
 * screen connects the fleet, so the connection state it shows is measured, not
 * assumed.
 */

import type { AppContext, RouteHandler } from "../types";
import { ensureMcpFleet, remountMcpFleet, mcpFleetStatus, executeMcpTool, mcpToolSpecs } from "../providers/native/mcp-fleet";
import { startMcpAuthorization } from "../providers/native/mcp-oauth";
import { agentAuthOk } from "../lib/agent-auth";
import { detectAgents } from "../lib/detect-agents";
import { buildAgentToolsInventory } from "../lib/agent-tools";
import { readAgentToolsSettings, writeAgentToolsSettings, writeAgentToolFilter } from "../lib/agent-tools-settings";
import { readAgents, registryHome } from "../agents/registry";
import { resolveAgentToolFilter, filterByName, parseAgentToolFilter } from "../agents/tool-filter";
import { homedir } from "node:os";
import { gatewayHttpHandler } from "../mcp/gateway";
import { readGatewaySettings, writeGatewaySettings, type GatewaySettings } from "../mcp/gateway/config";
import { executeTopicsTool, type TopicsToolContext } from "../providers/native/topics-tools";
import { loadSkill } from "../providers/native/tools";
import { topicsAppBaseUrl } from "../providers/claude-code-session";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { SSE_PING_MS } from "../lib/sse-ping";

/** The turn host reads the progress lines before an answer: one that predates them would not. */
const PROGRESS_HEADER = "x-topics-progress";

const HOLD_OPEN_BYTE = new TextEncoder().encode(" ");

/**
 * A JSON answer that may take minutes: a Topics tool can wait on a process or
 * on a person. Bun cuts a silent response at its idle timeout (255 s, see
 * `lib/sse-ping.ts`), so the body writes one space every `SSE_PING_MS` until
 * the value is ready. JSON allows whitespace before a value, so the caller
 * parses the same object. The caller closing the request aborts the signal
 * `run` gets: a stopped turn stops its tool, as `turnSignal` does in-process.
 * What `run` says meanwhile goes out as a line of its own, `{"progress": text}`,
 * before the value: only a caller that asked for it (`PROGRESS_HEADER`) may get one.
 */
function heldJson(req: Request, run: (signal: AbortSignal, say: (progress: string) => void) => Promise<unknown>): Response {
  const stop = new AbortController();
  const gone = () => stop.abort("caller-gone");
  req.signal?.addEventListener("abort", gone, { once: true });
  let timer: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (bytes: Uint8Array) => { try { controller.enqueue(bytes); } catch { /* the caller is gone */ } };
      timer = setInterval(() => write(HOLD_OPEN_BYTE), SSE_PING_MS);
      void run(stop.signal, (progress) => write(new TextEncoder().encode(`${JSON.stringify({ progress })}\n`)))
        .then(
          (value) => write(new TextEncoder().encode(JSON.stringify(value))),
          (err: unknown) => write(new TextEncoder().encode(JSON.stringify({ result: { content: err instanceof Error ? err.message : String(err), isError: true } }))),
        )
        .finally(() => {
          clearInterval(timer);
          req.signal?.removeEventListener("abort", gone);
          try { controller.close(); } catch { /* already cancelled */ }
        });
    },
    cancel() {
      clearInterval(timer);
      gone();
    },
  });
  return new Response(body, { headers: { "content-type": "application/json" } });
}

/** Same roster `/api/agent-config` reads: the engine's own agents, by id and name. */
function registryAgents(): Array<{ id: string; name: string }> {
  return readAgents(registryHome(), (p) => p.replace(/^~(?=\/|$)/, homedir())).map((a) => ({ id: a.id, name: a.name }));
}

/** `home`: where `/api/skills/load` reads the skills; this machine's home when absent (tests pass a scratch one). */
export function createMcpRouter(ctx: AppContext, opts: { home?: string } = {}): RouteHandler {
  const { json, readJSON, errorResponse } = ctx;

  return async (req: Request, url: URL, pathname: string, method: string): Promise<Response | null> => {
    /**
     * The gateway: one MCP endpoint a CLI session points at, mounting the
     * configured child servers on demand. Same credential as every route that
     * can run a tool for an agent: the daemon token.
     */
    // Gateway settings: children, skills folder, distilled folder, idle threshold.
    if (pathname === "/api/mcp/gateway/settings") {
      if (!agentAuthOk(req)) return errorResponse(401, "daemon token required");
      if (method === "GET") return json(readGatewaySettings());
      if (method === "PUT") {
        const body = (await readJSON(req)) as Partial<GatewaySettings> | null;
        const cur = readGatewaySettings();
        const idle = Number(body?.idleParkMinutes);
        const next: GatewaySettings = {
          children: Array.isArray(body?.children) ? body.children.filter((c) => c && typeof c.name === "string" && c.name !== "") : cur.children,
          skillsDir: typeof body?.skillsDir === "string" ? body.skillsDir : cur.skillsDir,
          distilledDir: typeof body?.distilledDir === "string" ? body.distilledDir : cur.distilledDir,
          idleParkMinutes: body?.idleParkMinutes !== undefined && Number.isFinite(idle) && idle >= 0 ? idle : cur.idleParkMinutes,
        };
        writeGatewaySettings(next);
        return json(next);
      }
    }
    if (pathname === "/api/mcp/gateway") {
      if (!agentAuthOk(req)) return errorResponse(401, "daemon token required");
      return gatewayHttpHandler(req);
    }
    if (pathname === "/api/mcp/fleet" && method === "GET") {
      // `?peek=1` answers with what is mounted NOW, without mounting: the tail
      // of the user menu's Tools row asks every time the menu opens, and
      // opening a menu must not start a fleet of MCP processes. The level
      // itself reads without it, and that read mounts.
      // `?agent=<id>` is the native engine asking for ITS turn's MCP config:
      // the fleet status narrowed to what that agent's filter allows, the same
      // rule the catalog page shows (`agents/tool-filter.ts`).
      const agentId = url.searchParams.get("agent");
      const scoped = (status: ReturnType<typeof mcpFleetStatus>) => {
        if (!agentId) return status;
        const filter = resolveAgentToolFilter(agentId, readAgentToolsSettings());
        return { ...status, servers: filterByName(filter, status.servers) };
      };
      if (url.searchParams.get("peek") === "1") return json(scoped(mcpFleetStatus()));
      await ensureMcpFleet();
      return json(scoped(mcpFleetStatus()));
    }
    /**
     * One call on the machine's MCP fleet, for a native turn running in its own
     * process (`native/turn-host/src/mcp.rs`). The fleet stays mounted here;
     * the answer carries the fleet's current specs, so a child the call just
     * mounted is offered to the turn's next round.
     */
    if (pathname === "/api/mcp/call" && method === "POST") {
      // Runs any tool of the machine's MCP servers: only Topics' own processes.
      if (!agentAuthOk(req)) return errorResponse(401, "daemon token required");
      const body = await readJSON(req) as { name?: unknown; input?: unknown } | null;
      if (typeof body?.name !== "string") return errorResponse(400, "name required");
      await ensureMcpFleet();
      const input = body.input && typeof body.input === "object" ? body.input as Record<string, unknown> : {};
      const name = body.name;
      if (req.headers.get(PROGRESS_HEADER) === "1") {
        return heldJson(req, async (_signal, say) => ({ result: await executeMcpTool(name, input, say), specs: mcpToolSpecs() }));
      }
      const result = await executeMcpTool(name, input);
      return json({ result, specs: mcpToolSpecs() });
    }
    /**
     * One Topics tool (`TOOL_HANDLERS`), for a native turn in its own process,
     * which does not carry the table (`native/turn-host/src/mcp.rs`). Run with the
     * context the provider builds (`topicsContext`): this server's own origin and
     * home, the turn's session key and profile. The two come from the spec through the
     * body; origin and home are this server's, never the caller's, so the
     * route cannot be pointed at another host. The answer is
     * `{ result: { content, isError?, images? } }`, the shape of
     * `/api/mcp/call`, and the same daemon token opens it.
     */
    if (pathname === "/api/topics-tools/call" && method === "POST") {
      if (!agentAuthOk(req)) return errorResponse(401, "daemon token required");
      const body = await readJSON(req) as { name?: unknown; input?: unknown; sessionKey?: unknown; profile?: unknown; callId?: unknown } | null;
      if (typeof body?.name !== "string") return errorResponse(400, "name required");
      if (typeof body.sessionKey !== "string" || !body.sessionKey) return errorResponse(400, "sessionKey required");
      const name = body.name;
      const input = body.input && typeof body.input === "object" ? body.input as Record<string, unknown> : {};
      const topics: TopicsToolContext = {
        baseUrl: topicsAppBaseUrl(),
        sessionKey: body.sessionKey,
        topicsHome: topicsHome(),
        ...(typeof body.profile === "string" ? { profile: body.profile } : {}),
        ...(typeof body.callId === "string" && body.callId ? { callId: body.callId } : {}),
      };
      return heldJson(req, async (signal) => ({ result: await executeTopicsTool(name, input, topics, signal) }));
    }
    /**
     * The `skill` tool's body, for the Rust turn host (`native/turn-host/src/mcp.rs`).
     * Its own route rather than `/api/topics-tools/call`: a skill is a coding
     * tool, not a `TOOL_HANDLERS` entry, and needs no session or profile. The
     * name gate of `slash-command-source.ts` and the answer's bytes stay in
     * `loadSkill`, one place. `cwd` is the turn's workspace. Same token and
     * answer shape as `/api/mcp/call`.
     */
    if (pathname === "/api/skills/load" && method === "POST") {
      if (!agentAuthOk(req)) return errorResponse(401, "daemon token required");
      const body = await readJSON(req) as { name?: unknown; cwd?: unknown } | null;
      if (!body || typeof body !== "object") return errorResponse(400, "a JSON object is required");
      // The model's `name` as it came, any type: `loadSkill` words a wrong one.
      const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : undefined;
      return json({ result: loadSkill(body.name, { home: opts.home, cwd }) });
    }
    /**
     * The agents' tools as one inventory (MCP, skills, CLIs), for the user menu
     * page and for `topics tools`. `?project=<dir>` adds that project's own
     * `.mcp.json` and skills.
     */
    if (pathname === "/api/agent-tools" && method === "GET") {
      await ensureMcpFleet();
      return json(buildAgentToolsInventory({
        projectDir: url.searchParams.get("project"),
        settings: readAgentToolsSettings(),
        fleet: mcpFleetStatus(),
        clis: detectAgents(),
        agents: registryAgents(),
        toolSpecs: mcpToolSpecs(),
        // `?agent=<id>` is the gateway asking for ITS mountable children: the
        // catalog narrowed to that agent's filter, same rule as the fleet above.
        agentId: url.searchParams.get("agent"),
      }));
    }
    /** Park or mount an MCP server, or change the extra sources. */
    if (pathname === "/api/agent-tools/settings" && method === "POST") {
      const body = await readJSON(req) as { park?: unknown; mount?: unknown; extraMcpFiles?: unknown; extraSkillDirs?: unknown } | null;
      const current = readAgentToolsSettings();
      let parked = current.parkedMcp;
      if (typeof body?.park === "string") parked = [...parked, body.park];
      if (typeof body?.mount === "string") parked = parked.filter((n) => n !== body.mount);
      const saved = writeAgentToolsSettings({
        parkedMcp: parked,
        ...(Array.isArray(body?.extraMcpFiles) ? { extraMcpFiles: body.extraMcpFiles as string[] } : {}),
        ...(Array.isArray(body?.extraSkillDirs) ? { extraSkillDirs: body.extraSkillDirs as string[] } : {}),
      });
      await remountMcpFleet();
      return json(saved);
    }
    /** Sets one agent's tool filter: `{ agent, mode: 'all'|'selected', servers }`. */
    if (pathname === "/api/agent-tools/agent-filter" && method === "POST") {
      const body = await readJSON(req) as { agent?: unknown } & Record<string, unknown> | null;
      const agentId = typeof body?.agent === "string" ? body.agent.trim() : "";
      if (!agentId) return errorResponse(400, "agent required");
      try {
        const filter = parseAgentToolFilter(body);
        const saved = writeAgentToolFilter(agentId, filter);
        return json(saved);
      } catch (err) {
        return errorResponse(400, err instanceof Error ? err.message : String(err));
      }
    }
    if (pathname === "/api/mcp/fleet/refresh" && method === "POST") {
      await remountMcpFleet();
      return json(mcpFleetStatus());
    }
    /**
     * Begin the sign-in for one OAuth-protected server.
     *
     * ANSWERS BEFORE THE SIGN-IN HAPPENS, which is the whole shape of this
     * route. Discovery and client registration are awaited here because they
     * are the steps that fail for a reason worth showing; the part that waits
     * on a person is the loopback listener, and holding an http request open
     * for the five minutes they might take would be a request that dies of its
     * own timeout while the sign-in is still going fine.
     *
     * There is no second route to poll. When the callback lands, this re-mounts
     * through `remountMcpFleet`, the same call the panel's own re-check button
     * makes, so the fleet the panel is already polling turns green on its own.
     */
    if (pathname === "/api/mcp/oauth/start" && method === "POST") {
      const body = (await readJSON(req)) as { server?: unknown } | null;
      const server = typeof body?.server === "string" ? body.server.trim() : "";
      if (!server) return errorResponse(400, "a server name is required");
      try {
        const { authorizeUrl, completion } = await startMcpAuthorization(server);
        void completion
          .then((ok) => (ok ? remountMcpFleet() : undefined))
          .catch(() => { /* a re-mount that fails leaves the old status, which is honest */ });
        return json({ authorizeUrl });
      } catch (err) {
        // 502: what failed is the conversation with somebody else's
        // authorization server, not the request this client made.
        return errorResponse(502, err instanceof Error ? err.message : String(err));
      }
    }
    return null;
  };
}
