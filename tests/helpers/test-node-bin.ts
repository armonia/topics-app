/**
 * The `node` the tests spawn. The PTY bridge is a `.mjs` that runs on Node, not
 * on Bun, because it uses `node-pty`.
 */
import fs from "node:fs";

/** The variable that names it, then the usual places, then whatever PATH finds. */
export function resolveNodeBin(): string {
  const candidates = [process.env.TOPICS_TEST_NODE, "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];
  return candidates.find((path): path is string => !!path && fs.existsSync(path)) ?? "node";
}

/** Blames the machine and not the code under test: a bare `ENOENT` reads as a defect of the bridge. */
export function missingNodeMessage(bin: string, cause: unknown): string {
  return (
    `Cannot start the bridge with \`${bin}\`: ${cause instanceof Error ? cause.message : String(cause)}\n` +
    `This test needs Node. Put it on PATH or name it with TOPICS_TEST_NODE=/path/to/node.`
  );
}
