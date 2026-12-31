/**
 * What the channel service says of itself, asked of its own command at most once
 * a minute for the whole server. Null: it is not installed here.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runBounded, type BoundedResult } from "../../scripts/lib/git/bounded-spawn";
import type { ChannelHealth } from "./channel-feed";

const TTL_MS = 60_000;
let known: { at: number; health: ChannelHealth } | null = null;
let asking: Promise<ChannelHealth> | null = null;

/** The service's word for a dropped link. Its other problems name a service too, with the link still up. */
const DROPPED = /scollegat/i; // allow-italian: the channel service's wire word

/**
 * A run of `jarvis-channels health`. When the service answered, `lost` keeps the
 * items of its report (`; ` apart) that say a link is down. A command that did not
 * start, ran past its deadline or failed without a word is no answer: no `lost`.
 */
export function healthOf(r: Pick<BoundedResult, "stdout" | "stderr" | "exitCode" | "timedOut" | "spawnFailed">): ChannelHealth {
  const text = (r.stdout + r.stderr).trim();
  const ok = !r.spawnFailed && r.exitCode === 0 && !text.startsWith("⚠");
  if (ok || r.spawnFailed || r.timedOut || !text) return { text: text || "ok", ok };
  const items = text.replace(/^[^\p{L}\p{N}]*Canali:\s*/u, "").split("; "); // allow-italian: the service's report header
  return { text, ok, lost: items.filter((item) => DROPPED.test(item)).join("; ") };
}

async function ask(): Promise<ChannelHealth> {
  const r = await runBounded(["jarvis-channels", "health"], { timeoutMs: 10_000 });
  const health = healthOf(r);
  known = { at: Date.now(), health };
  return health;
}

export async function readChannelHealth(home: string): Promise<ChannelHealth | null> {
  if (!existsSync(join(home, "config.json"))) return null;
  if (known && Date.now() - known.at < TTL_MS) return known.health;
  asking ??= ask().finally(() => { asking = null; });
  return asking;
}
