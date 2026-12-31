/**
 * Talks to `src/bin/driver.rs`, for the parity test. Not a server. A function
 * of another slice, which the Rust crate only declares (`src/ports.rs`), is
 * answered here with Bun's own code.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { agentTypeDescription, readAgentProfiles } from "../../server/lib/agent-profiles";
import { parseCodexRollout } from "../../server/lib/codex-transcript-import";
import { readSessionToken, sessionHeaders } from "../../scripts/lib/bridge/session-token";
import { DELIVERY_ANSWER_LEG_MS } from "../../server/mcp/board-tools";
import { subagentWakeText } from "../../server/lib/subagent-wake-text";
import { renderViewAppShell } from "../../server/views/view-html";
import { askImagePath, cleanImageRef, cleanImageRefs, questionImageRefs, talksAboutPictures } from "../../shared/ask-images";
import { listenUrl, reachableFromNetwork } from "../../shared/background-work";
import { acceptanceBarLine, hasCodeToLand, PARKED_WAITED_OUT } from "../../shared/board";
import { isBoardActionLabel, LAND_ACTION_LABEL } from "../../shared/board-parking";
import { questionAsksHuman } from "../../shared/board-questions";
import { archivedSentence } from "../../shared/card-merge-note";
import { commentAuthorLabel } from "../../shared/comment-author";
import { VIEW_ID_RE, viewSummary } from "../../shared/views";

export const DRIVER = process.env.TOPICS_MCP_DRIVER
  ?? join(import.meta.dir, "target/debug", process.platform === "win32" ? "driver.exe" : "driver");

/** What a test fakes: the machinery behind a port, the same for both sides. */
export interface Fakes {
  scanBrowsers?: (domains: string[]) => unknown;
  phoneTest?: (request: unknown) => unknown;
  mcpConnect?: (name: string, def: unknown) => unknown;
  mcpCall?: (name: string, tool: string, args: unknown) => unknown;
  mcpClose?: (name: string) => unknown;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- values of the wire
const PORTS: Record<string, (...args: any[]) => unknown> = {
  commentAuthorLabel: (a) => commentAuthorLabel(a).label,
  acceptanceBarLine,
  archivedSentence: (c) => archivedSentence(c ?? undefined),
  questionAsksHuman: (options) => questionAsksHuman({ options }),
  isBoardActionLabel,
  landActionLabel: () => LAND_ACTION_LABEL,
  parkedWaitedOut: () => PARKED_WAITED_OUT,
  hasCodeToLand,
  checksLegMs: () => DELIVERY_ANSWER_LEG_MS,
  subagentWakeText: (r) => subagentWakeText([r]),
  cleanImageRef,
  cleanImageRefs,
  questionImageRefs,
  askImagePath,
  talksAboutPictures,
  viewSummary,
  viewAppShell: () => renderViewAppShell(),
  isViewId: (id) => VIEW_ID_RE.test(id),
  sessionHeaders: (home, key) => {
    const token = readSessionToken(home, key);
    return token ? Object.entries(sessionHeaders(token, key)) : [];
  },
  agentTypeDescription: () => agentTypeDescription(readAgentProfiles({ home: homedir(), cwd: process.cwd() })),
  reachableFromNetwork: (host) => reachableFromNetwork({ host, port: 0 }),
  listenUrl: (host, port) => listenUrl({ host, port }),
  parseCodexRollout: (text) => parseCodexRollout(text),
};

export function startDriver(fakes: Fakes = {}) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --manifest-path native/server-mcp/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  let done: ((result: unknown) => void) | null = null;
  const send = (message: unknown) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  createInterface({ input: child.stdout!, crlfDelay: Infinity }).on("line", async (line) => {
    const message = JSON.parse(line) as { port?: string; args?: unknown[]; result?: unknown };
    if (!message.port) {
      done?.(message.result);
      return;
    }
    const fn = PORTS[message.port] ?? (fakes as Record<string, (...a: unknown[]) => unknown>)[message.port];
    // A helper that throws must not leave the driver waiting.
    let reply: unknown = null;
    try {
      if (fn) reply = (await fn(...(message.args ?? []))) ?? null;
    } catch (err) {
      reply = { error: String(err) };
    }
    send({ reply });
  });
  let queue: Promise<unknown> = Promise.resolve();
  return {
    /** One command at a time, as the driver reads them. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the shape depends on the operation
    ask<T = any>(command: Record<string, unknown>): Promise<T> {
      const next = queue.then(() => new Promise<T>((resolve) => {
        done = resolve as (result: unknown) => void;
        send(command);
      }));
      queue = next;
      return next;
    },
    stop: () => void child.stdin!.end(),
  };
}
