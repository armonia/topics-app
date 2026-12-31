/**
 * One tool call through the Topics MCP bridge of a session: the command and the
 * arguments the server wrote into the `--mcp-config` it hands the CLI, run as
 * the real CLI runs them, over stdio.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

export interface Bridge {
  command: string;
  args: string[];
}

/** The `topics` bridge of this fake CLI's own `--mcp-config`, or null. */
export function bridgeOfArgv(argv: string[] = process.argv): Bridge | null {
  const i = argv.indexOf("--mcp-config");
  if (i < 0 || !argv[i + 1]) return null;
  try {
    const config = JSON.parse(readFileSync(argv[i + 1]!, "utf8")) as { mcpServers?: { topics?: Partial<Bridge> } };
    const spec = config.mcpServers?.topics;
    return spec?.command ? { command: spec.command, args: spec.args ?? [] } : null;
  } catch {
    return null;
  }
}

/** The text the tool answers with. Throws when the bridge ends or answers an error. */
export function callBridgeTool(bridge: Bridge, name: string, args: Record<string, unknown>): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(bridge.command, bridge.args, { stdio: ["pipe", "pipe", "inherit"] });
    const send = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    let pending = "";
    child.on("error", fail);
    child.on("exit", (code) => fail(new Error(`the bridge ended (${code}) before answering`)));
    child.stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString();
      let nl: number;
      while ((nl = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (!line) continue;
        const reply = JSON.parse(line) as { id?: number; error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[] } };
        if (reply.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/call", params: { name, arguments: args } });
        } else if (reply.id === 2) {
          const text = reply.result?.content?.map((c) => c.text ?? "").join("") ?? "";
          child.kill();
          if (reply.error || reply.result?.isError) fail(new Error(reply.error?.message ?? text));
          else done(text);
        }
      }
    });
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } });
  });
}
