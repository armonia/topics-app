/**
 * Test support: a scratch database with the real `free_router_usage` migration
 * applied, and an upstream that answers like an OpenAI-compatible API.
 */
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createFreeUsageStore, type FreeUsageStore } from "./usage";

/** The usage store over an in-memory DB built from the migration file itself. */
export function scratchUsageStore(): { store: FreeUsageStore; db: Database } {
  const db = new Database(":memory:");
  const dir = join(import.meta.dir, "..", "..", "db", "migrations");
  const file = readdirSync(dir).find((name) => name.endsWith("-free-router-usage.sql"));
  if (!file) throw new Error("free-router-usage migration not found");
  db.exec(readFileSync(join(dir, file), "utf8"));
  return { store: createFreeUsageStore(() => db), db };
}

/** A chat completion body with tokens in `usage`, as a JSON answer. */
export function completion(content: string, usage: { prompt: number; completion: number }, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    choices: [{ index: 0, message: { role: "assistant", content, ...extra }, finish_reason: "stop" }],
    usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion },
  });
}
