/**
 * What the channel service says of itself, asked of its own command at most once
 * a minute for the whole server. Null: it is not installed here.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runBounded } from "../lib/bounded-spawn";
import type { ChannelHealth } from "./channel-feed";

const TTL_MS = 60_000;
let known: { at: number; health: ChannelHealth } | null = null;
let asking: Promise<ChannelHealth> | null = null;

async function ask(): Promise<ChannelHealth> {
  const r = await runBounded(["jarvis-channels", "health"], { timeoutMs: 10_000 });
  const text = (r.stdout + r.stderr).trim();
  const health = { text: text || "ok", ok: !r.spawnFailed && r.exitCode === 0 && !text.startsWith("⚠") };
  known = { at: Date.now(), health };
  return health;
}

export async function readChannelHealth(home: string): Promise<ChannelHealth | null> {
  if (!existsSync(join(home, "config.json"))) return null;
  if (known && Date.now() - known.at < TTL_MS) return known.health;
  asking ??= ask().finally(() => { asking = null; });
  return asking;
}
