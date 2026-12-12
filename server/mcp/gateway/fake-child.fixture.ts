// Minimal stdio MCP server for the gateway tests: one tool, `echo`.
import { createInterface } from "node:readline";

const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
createInterface({ input: process.stdin }).on("line", (raw) => {
  const msg = JSON.parse(raw) as { id?: number; method?: string; params?: { arguments?: { text?: string } } };
  if (msg.id === undefined) return;
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  else if (msg.method === "tools/list") send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
  else if (msg.method === "tools/call") send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `echo:${msg.params?.arguments?.text}` }] } });
  else send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
