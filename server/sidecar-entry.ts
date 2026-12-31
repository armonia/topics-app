/**
 * THE ENTRY POINT THE SHIPPED SERVER BINARY IS COMPILED FROM.
 *
 * `scripts/build-server-sidecar.sh` compiles THIS file, not `server.ts`, for one
 * reason: the installed app must be able to start its detached ai-bridge daemon
 * without a second runtime on the machine. In a checkout the daemon is a script
 * next to the server and Bun runs it; in the bundle there is no script and no
 * Bun, only this binary, so the binary has to be able to be the daemon too.
 * Given `--ai-bridge-daemon` it is. See `scripts/lib/bridge/ai-bridge-daemon-argv.ts`
 * for the measurement that made this necessary.
 *
 * Both branches are DYNAMIC imports on purpose: a static import of `server.ts`
 * would evaluate the whole server module graph (database, routes, watchers)
 * before we even look at argv, which is exactly what a 40 MB daemon must not do.
 *
 * Nothing imports this file: it is declared as an entry in `knip.jsonc`.
 */
import { DISK_ROUND_FLAG } from "./lib/disk-scanner";
import { AI_BRIDGE_DAEMON_FLAG } from "../scripts/lib/bridge/ai-bridge-daemon-argv";
import { TOPICS_MCP_BRIDGE_FLAG } from "./lib/topics-mcp-bridge-argv";

if (process.argv.includes("--native-selftest")) {
  const { loadNativeModule, nativeModuleLoadError } = await import("./lib/native-addon");
  const nativeModule = loadNativeModule();
  const commitId = nativeModule?.gitHeadCommitId(process.cwd());
  if (nativeModule && commitId) {
    console.log(`native ok ${nativeModule.nativeVersion()} ${commitId}`);
    process.exit(0);
  }

  const reason = nativeModule ? `HEAD not found in ${process.cwd()}` : nativeModuleLoadError();
  console.error(`native selftest failed: ${reason}`);
  process.exit(1);
} else if (process.argv.includes("--census-worker-selftest")) {
  // The census worker is a separate build entrypoint: a binary built without it
  // starts fine and fails only when the worker is spawned. The sidecar smoke runs this.
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { censusWorkerSelftest } = await import("./services/external-sessions");
  const dir = mkdtempSync(join(tmpdir(), "census-selftest-"));
  const failure = await censusWorkerSelftest(dir);
  rmSync(dir, { recursive: true, force: true });
  if (failure) {
    console.error(`census worker selftest failed: ${failure}`);
    process.exit(1);
  }
  console.log("census worker ok");
  process.exit(0);
} else if (process.argv.includes(DISK_ROUND_FLAG)) {
  // One round of the disk map, in a process that ends with it (`disk-scanner.ts`).
  const { runDiskRoundChild } = await import("./lib/disk-round-child");
  await runDiskRoundChild();
} else if (process.argv.includes(AI_BRIDGE_DAEMON_FLAG)) {
  // runtime-dep-ok: a STATIC specifier, so the compiler embeds the daemon in
  // this same binary. Nothing is read from disk and no runtime is looked up.
  // The daemon reads its own flags (`--socket`, `--store-dir`, `--parent-pid`)
  // straight off process.argv and starts listening on import.
  await import("../runtime/bridges/ai-bridge.mjs");
} else if (process.argv.includes(TOPICS_MCP_BRIDGE_FLAG)) {
  // runtime-dep-ok: a STATIC specifier, embedded like the daemon above. The
  // agent CLI spawns this as its stdio MCP server; without the branch the
  // binary started a second Topics server instead (`topics-mcp-bridge-argv.ts`).
  const { runTopicsMcpServer } = await import("./mcp/topics-mcp-server.ts");
  await runTopicsMcpServer();
} else {
  await import("../server.ts");
}
