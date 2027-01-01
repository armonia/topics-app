/**
 * The driver of the records (`src/bin/driver_records.rs`), asked synchronously:
 * two named pipes and a blocking read. What Rust asks back
 * (`src/ports/records.rs`) is answered by the caller.
 */
import type { Database } from "bun:sqlite";
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentAuthorSql } from "../../../shared/comment-author";

/** The columns of a delivery the board keeps a copy of. */
const SNAPSHOT_COLUMNS = [
  "delivery_branch", "delivery_commit", "delivery_files_changed", "delivery_insertions", "delivery_deletions",
  "delivery_uncommitted_files", "checks_state", "checks_json", "checks_commit",
];

export const RECORDS_DRIVER = process.env.TOPICS_RECORDS_DRIVER ?? join(import.meta.dir, "../target/release/driver_records");

// Bun types nothing here on purpose: the bridge carries JSON.
type Json = any;
export type Answers = Record<string, (args: Json) => unknown>;

let pipes: { write: number; read: number } | null = null;
let rest = "";
const chunk = Buffer.alloc(1 << 20);

function open(): { write: number; read: number } {
  if (pipes) return pipes;
  if (!existsSync(RECORDS_DRIVER)) throw new Error(`no driver at ${RECORDS_DRIVER}: cargo build --release --bin driver_records`);
  const dir = mkdtempSync(join(tmpdir(), "records-pipes-"));
  const [input, output] = [join(dir, "in"), join(dir, "out")];
  if (Bun.spawnSync(["mkfifo", input, output]).exitCode !== 0) throw new Error("mkfifo failed");
  // Rust writes a path under the home as `~/...`, and a checkout may sit under the home or not.
  const env = { ...process.env, HOME: join(tmpdir(), "records-no-home") };
  Bun.spawn(["sh", "-c", 'exec "$0" <"$1" >"$2"', RECORDS_DRIVER, input, output], { env, stdio: ["ignore", "ignore", "inherit"] }).unref();
  pipes = { write: openSync(input, "w"), read: openSync(output, "r") };
  rmSync(dir, { recursive: true });
  send({ agentAuthorSql: agentAuthorSql(), snapshotColumns: SNAPSHOT_COLUMNS });
  process.on("exit", () => { closeSync(pipes!.write); });
  return pipes;
}

export function send(message: Json): void {
  const bytes = Buffer.from(`${JSON.stringify(message)}\n`);
  for (let at = 0; at < bytes.length;) at += writeSync(open().write, bytes, at);
}

const decoder = new TextDecoder();
export function receive(): Json {
  for (;;) {
    const end = rest.indexOf("\n");
    if (end >= 0) {
      const line = rest.slice(0, end);
      rest = rest.slice(end + 1);
      // The crate logs to stdout as Bun does; a message of the protocol is an object.
      if (!line.startsWith("{")) { process.stderr.write(`${line}\n`); continue; }
      return JSON.parse(line);
    }
    const n = readSync(open().read, chunk);
    if (n === 0) throw new Error("the driver died");
    rest += decoder.decode(chunk.subarray(0, n), { stream: true });
  }
}

/** One operation of the driver. */
export function rust(op: string, db: Database | null, args: Json, answers: Answers = {}): Json {
  open();
  send({ op, db: db?.filename ?? "", args });
  for (;;) {
    const message = receive();
    if ("done" in message) return message.done;
    if ("refused" in message) throw new Error(`${message.refused.code}: ${message.refused.message}`);
    if ("broken" in message) throw new Error(message.broken);
    const answer = answers[message.call];
    if (!answer) throw new Error(`nobody answers ${message.call}, asked by ${op}`);
    let reply: Json;
    try { reply = { reply: answer(message.args) ?? null }; } catch (error) { reply = { failed: String((error as Error).message) }; }
    send(reply);
  }
}
