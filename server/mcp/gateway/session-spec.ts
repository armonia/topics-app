/**
 * The entry a CLI session gets in its MCP config to reach the gateway.
 * Null while nothing is configured, so a fresh install adds no tool schema
 * to any session.
 */
import { readDaemonToken } from "../../../scripts/lib/topics-http";
import { readGatewaySettings } from "./config";

export interface GatewayServerSpec {
  type: "http";
  url: string;
  headers: Record<string, string>;
}

export function gatewayServerSpec(baseUrl: string, topicsHome: string): GatewayServerSpec | null {
  const s = readGatewaySettings();
  if (s.children.length === 0 && !s.skillsDir && !s.distilledDir) return null;
  const token = readDaemonToken(topicsHome);
  if (!token) return null;
  return { type: "http", url: `${baseUrl.replace(/\/+$/, "")}/api/mcp/gateway`, headers: { "x-daemon-token": token } };
}
