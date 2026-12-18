/**
 * The free channels, in the order the router tries them.
 *
 * Ported from the standalone free-router (one OpenAI-compatible endpoint over
 * the free LLM tiers). Order = Artificial Analysis intelligence index, then
 * reliability; the table with sources and limits is docs/free-providers.md.
 *
 * Pure data plus the one question asked of it (`chainFor`): no key, no network.
 * A channel names the CREDENTIAL it needs, never the key itself: keys live in
 * the server credentials (`key-store.ts`), read at request time.
 */

/** Names of the keys the free channels read from the server credentials. */
export const FREE_CREDENTIAL_NAMES = [
  "gemini",
  "groq",
  "nim",
  "cloudflare",
  "cloudflare-account",
  "zai",
  "inception",
  "amd",
] as const;
export type FreeCredentialName = (typeof FREE_CREDENTIAL_NAMES)[number];

export interface FreeChannelCap {
  unit: "tokens" | "requests";
  limit: number;
  period: "day";
}

export interface FreeChannel {
  id: string;
  /** Artificial Analysis index at the time of the ranking; null = not ranked. */
  aa: number | null;
  /** Base URL of the OpenAI-compatible API. `{account}` is filled from `accountKey`. */
  base: string;
  model: string;
  /** Credential holding the bearer; null = a keyless channel (Kilo gateway). */
  key: FreeCredentialName | null;
  /** Credential holding the account id the base URL needs (Cloudflare). */
  accountKey?: FreeCredentialName;
  /** Known free allowance, for the usage report. */
  cap?: FreeChannelCap;
  /** A channel that costs money past a daily threshold (Cloudflare on Workers Paid):
   *  the router stops using it before the threshold, estimating each request. */
  dailyNeurons?: number;
  note?: string;
}

const GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai";
const GROQ = "https://api.groq.com/openai/v1";
const NIM = "https://integrate.api.nvidia.com/v1";
const KILO = "https://api.kilo.ai/api/gateway";
const TOKEN_FACTORY = "https://developer.amd.com.cn/radeon/api/v1";
const INCEPTION = "https://api.inceptionlabs.ai/v1";
const WORKERS_AI = "https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1";

export const FREE_CHANNELS: readonly FreeChannel[] = [
  { id: "gemini-3.8-flash", aa: 30, cap: { unit: "requests", limit: 20, period: "day" }, base: GEMINI,
    model: "gemini-3.8-flash", key: "gemini", note: "~20 requests a day" },
  // AMD Token Factory: free with a daily cap in points, does not train, personal use only.
  { id: "amd-deepseek-v4.1-flash", aa: 29, base: TOKEN_FACTORY, model: "DeepSeek-V4.1-Flash", key: "amd", note: "daily cap in points" },
  { id: "amd-glm-5.3-flash", aa: 28, base: TOKEN_FACTORY, model: "GLM-5.3-Flash", key: "amd", note: "same cap as above" },
  { id: "groq-qwen3.8-27b", aa: 18, cap: { unit: "tokens", limit: 200_000, period: "day" }, base: GROQ,
    model: "qwen/qwen3.8-27b", key: "groq", note: "1K requests, 200K tokens a day" },
  { id: "nim-nemotron-ultra", aa: 12, base: NIM, model: "nvidia/nemotron-3-ultra-550b-a55b", key: "nim" },
  { id: "kilo-nemotron-ultra", aa: 12, cap: { unit: "requests", limit: 4800, period: "day" }, base: KILO,
    model: "nvidia/nemotron-3-ultra-550b-a55b:free", key: null },
  { id: "gemini-3.5-flash-lite", aa: 12, cap: { unit: "requests", limit: 500, period: "day" }, base: GEMINI,
    model: "gemini-3.5-flash-lite", key: "gemini", note: "~500 requests a day" },
  { id: "nim-nemotron-super", aa: 7, base: NIM, model: "nvidia/nemotron-3-super-120b-a12b", key: "nim" },
  { id: "mercury-2.5", aa: 7, base: INCEPTION, model: "mercury-2.5", key: "inception", note: "100M tokens once" },
  { id: "groq-gpt-oss-120b", aa: 4, cap: { unit: "tokens", limit: 200_000, period: "day" }, base: GROQ,
    model: "openai/gpt-oss-120b", key: "groq", note: "1K requests, 200K tokens a day" },
  { id: "cf-gpt-oss-120b", aa: 4, base: WORKERS_AI, model: "@cf/openai/gpt-oss-120b", key: "cloudflare",
    accountKey: "cloudflare-account", dailyNeurons: 9000, note: "10K neurons a day free, then paid" },
  { id: "glm-4.7-flash", aa: null, base: "https://api.z.ai/api/paas/v4", model: "glm-4.7-flash", key: "zai", note: "concurrency 1, often overloaded" },
  { id: "glm-4.5-flash", aa: null, base: "https://api.z.ai/api/paas/v4", model: "glm-4.5-flash", key: "zai", note: "concurrency 1" },
];

/** Providers for models outside the chain, asked for by name as `<provider>/<model>`:
 *  the executor bench uses them to try a new model before ranking it. */
export const FREE_PROVIDERS: Readonly<Record<string, { base: string; key: FreeCredentialName | null }>> = {
  kilo: { base: KILO, key: null },
  nim: { base: NIM, key: "nim" },
  gemini: { base: GEMINI, key: "gemini" },
  inception: { base: INCEPTION, key: "inception" },
  zai: { base: "https://api.z.ai/api/paas/v4", key: "zai" },
  groq: { base: GROQ, key: "groq" },
};

const BY_ID = new Map(FREE_CHANNELS.map((channel) => [channel.id, channel]));

/**
 * The channels a model id asks for:
 *  - `free-auto` (or anything unknown) = the whole chain;
 *  - `free-auto:<id>` = the chain from that channel on;
 *  - a channel id = that channel alone;
 *  - `<provider>/<model>` = that model on that provider, outside the chain.
 */
export function chainFor(model: string | undefined): FreeChannel[] {
  const id = model ?? "free-auto";
  const direct = BY_ID.get(id);
  if (direct) return [direct];
  const slash = id.indexOf("/");
  if (slash > 0) {
    const provider = FREE_PROVIDERS[id.slice(0, slash)];
    const name = id.slice(slash + 1);
    if (provider && name) return [{ id, aa: null, base: provider.base, model: name, key: provider.key }];
  }
  if (id.startsWith("free-auto:")) {
    const from = BY_ID.get(id.slice("free-auto:".length));
    if (from) return FREE_CHANNELS.slice(FREE_CHANNELS.indexOf(from));
  }
  return [...FREE_CHANNELS];
}
