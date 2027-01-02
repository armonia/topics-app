/**
 * Talks to `src/bin/driver.rs`, for the parity test. Not a server. A function
 * of another slice, which the Rust crate only declares (`src/ports.rs`), is
 * answered here: by `shared/` itself, or for server code by what the test says
 * was recorded.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { askImagePath, cleanImageRef, cleanImageRefs, questionImageRefs } from "../../shared/ask-images";
import { listenUrl, reachableFromNetwork } from "../../shared/background-work";
import { hasCodeToLand } from "../../shared/board";
import { isBoardActionLabel, LAND_ACTION_LABEL } from "../../shared/board-parking";
import { questionAsksHuman } from "../../shared/board-questions";
import { commentAuthorLabel } from "../../shared/comment-author";
import { VIEW_ID_RE, viewSummary } from "../../shared/views";
import { bunShared } from "../bun-shared";

const { talksAboutPictures } = bunShared(import.meta.path, "ask-images");
const { acceptanceBarLine, PARKED_WAITED_OUT } = bunShared(import.meta.path, "board");
const { archivedSentence } = bunShared(import.meta.path, "card-merge-note");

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
/** The ports `shared/` answers. */
const PORTS: Record<string, (...args: any[]) => unknown> = {
  commentAuthorLabel: (a) => commentAuthorLabel(a).label,
  acceptanceBarLine,
  archivedSentence: (c) => archivedSentence(c ?? undefined),
  questionAsksHuman: (options) => questionAsksHuman({ options }),
  isBoardActionLabel,
  landActionLabel: () => LAND_ACTION_LABEL,
  parkedWaitedOut: () => PARKED_WAITED_OUT,
  hasCodeToLand,
  cleanImageRef,
  cleanImageRefs,
  questionImageRefs,
  askImagePath,
  talksAboutPictures,
  viewSummary,
  isViewId: (id) => VIEW_ID_RE.test(id),
  reachableFromNetwork: (host) => reachableFromNetwork({ host, port: 0 }),
  listenUrl: (host, port) => listenUrl({ host, port }),
};

export function startDriver(recorded: (port: string, args: unknown[]) => unknown, fakes: Fakes = {}) {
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
      reply = (fn ? await fn(...(message.args ?? [])) : recorded(message.port, message.args ?? [])) ?? null;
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
