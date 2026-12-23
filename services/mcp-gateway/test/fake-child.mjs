#!/usr/bin/env node
/**
 * A minimal stdio MCP server used only by the smoke test.
 *
 * Exposes three tools covering the outcomes the gateway has to tell apart:
 *   echo      → ordinary success
 *   soft_fail → success-shaped response carrying isError:true (tool-level failure)
 *   hard_fail → throws, so the JSON-RPC call itself errors
 *   sleep     → answers after args.ms: a call that stays in flight
 *
 * Con LIST_FAIL=1 tools/list risponde con un errore: initialize riesce, l'elenco no.
 *
 * Con EXIT_DELAY_MS esce solo tanto dopo la fine di stdin, come un server vero
 * carico; con EXIT_MARK scrive quel file appena il gateway comincia a chiuderlo.
 * Il primo argomento (il nome del figlio) serve solo a riconoscerlo in ps.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { writeFileSync } from "fs";

if (process.env.EXIT_DELAY_MS) {
  process.stdin.on("end", () => {
    if (process.env.EXIT_MARK) writeFileSync(process.env.EXIT_MARK, String(Date.now()));
    setTimeout(() => process.exit(0), Number(process.env.EXIT_DELAY_MS));
  });
}

const server = new Server({ name: "fake-child", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (process.env.LIST_FAIL) throw new Error("list boom");
  return {
  tools: [
    { name: "echo", description: "Echo back the text", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
    { name: "soft_fail", description: "Return isError:true", inputSchema: { type: "object", properties: {} } },
    { name: "hard_fail", description: "Throw", inputSchema: { type: "object", properties: {} } },
    { name: "sleep", description: "Answer after ms milliseconds", inputSchema: { type: "object", properties: { ms: { type: "number" } } } },
  ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === "echo") return { content: [{ type: "text", text: String(args.text ?? "") }] };
  if (name === "soft_fail") return { content: [{ type: "text", text: "nope" }], isError: true };
  if (name === "hard_fail") throw new Error("boom");
  if (name === "sleep") { await new Promise((r) => setTimeout(r, Number(args.ms) || 0)); return { content: [{ type: "text", text: "slept" }] }; }
  throw new Error(`unknown tool: ${name}`);
});

await server.connect(new StdioServerTransport());
