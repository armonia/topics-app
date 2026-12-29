// Writes src/catalog.json from Bun's own tool list, so names, descriptions and
// schemas are Bun's bytes. `bun native/server-mcp/gen-catalog.ts` regenerates
// it; the parity test fails while it is stale.
import { TOOLS, runScriptDescription } from "../../server/mcp/tool-catalog";
import { RUN_COMMAND_BOARD_DESCRIPTION } from "../../server/mcp/command-tools";
import { browserTools } from "../../server/browser-tools";
import { BRIDGED_BROWSER_ENDPOINTS, READ_ONLY_BROWSER_ENDPOINTS } from "../../server/browser-tool-spec";

export function catalogText(): string {
  return JSON.stringify({
    tools: TOOLS,
    runCommandBoardDescription: RUN_COMMAND_BOARD_DESCRIPTION,
    runScriptNoShellDescription: runScriptDescription(false),
    bridgedBrowserEndpoints: BRIDGED_BROWSER_ENDPOINTS,
    readOnlyBrowserEndpoints: [...READ_ONLY_BROWSER_ENDPOINTS],
    passthroughBrowserTools: browserTools,
  }) + "\n";
}

if (import.meta.main) await Bun.write(new URL("src/catalog.json", import.meta.url), catalogText());
