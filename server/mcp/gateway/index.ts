import { gatewayNativeTools } from "./builtins";
import { McpGateway } from "./gateway";
import { createGatewayHttp } from "./http";

/** The process-wide gateway, created on first use so a server that never gets a gateway call pays nothing. */
let shared: { gateway: McpGateway; handle: (req: Request) => Promise<Response> } | null = null;

export function gatewayHttpHandler(req: Request): Promise<Response> {
  if (!shared) {
    const gateway = new McpGateway({ builtins: [gatewayNativeTools] });
    shared = { gateway, handle: createGatewayHttp(gateway) };
  }
  return shared.handle(req);
}

export function closeGateway(): void {
  shared?.gateway.close();
  shared = null;
}
