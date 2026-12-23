/**
 * One OpenAI-compatible chat endpoint over the free LLM tiers, inside the server.
 *
 * WHY. Free tiers fail often and each in its own way: NIM answers 503
 * "overloaded", Z.ai 429 at concurrency 1, Gemini has a daily request cap. A
 * client that targets one of them stops at the first hiccup. Here the client
 * asks for `free-auto` and the router tries the channels in order until one
 * answers.
 *
 * HOW. Failover happens only BEFORE the first byte of the answer: on 429, 5xx,
 * a timeout or a network error the next channel is tried and the failed one is
 * benched for a few minutes. Once the stream started it is forwarded as is:
 * switching model mid-answer would break tool calls. A genuine 4xx (malformed
 * request) goes back to the client without burning the other channels.
 *
 * Never code under NDA on these channels: free tiers may log and train on it.
 */
import { chainFor, FREE_CHANNELS, type FreeChannel, type FreeCredentialName } from "./channels";
import { extractUsage, freeUsageReport, utcDay, type FreeUsageStore } from "./usage";
import type { FreeUsageReport } from "../../../shared/free-models";

/** Bench length per failure kind. A hung channel tends to stay hung for minutes:
 *  60 s cost another timeout on the next round. */
export const BENCH_MS = { "429": 300_000, "5xx": 120_000, net: 300_000, dead: 3_600_000 } as const;
type BenchReason = keyof typeof BENCH_MS;

const FIRST_BYTE_TIMEOUT_MS = 90_000;
/** Bytes of the stream tail kept to read the final `usage` event from. */
const TAIL_BYTES = 16_384;
/** Fields Gemini's OpenAI-compatible API rejects and some clients send. */
const GEMINI_REJECTED_FIELDS = ["parallel_tool_calls", "store", "metadata", "prompt_cache_key"];

export interface FreeRouterDeps {
  usage: FreeUsageStore;
  /** The value of a credential, read at request time; undefined = not configured. */
  credential: (name: FreeCredentialName) => string | undefined;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

export interface FreeRouter {
  chat(body: Record<string, unknown>): Promise<Response>;
  models(): { object: "list"; data: Array<{ id: string; object: "model"; owned_by: string }> };
  usageReport(day?: string): FreeUsageReport;
  benched(channelId: string): BenchReason | null;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** How long a request may wait for its first byte: short requests that hang are a hung
 *  channel, large contexts need more room. */
function firstByteBudgetMs(payloadBytes: number): number {
  return Math.min(FIRST_BYTE_TIMEOUT_MS, 25_000 + Math.floor(payloadBytes / 20_000) * 1000);
}

export function createFreeRouter(deps: FreeRouterDeps): FreeRouter {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const bench = new Map<string, { reason: BenchReason; until: number }>();

  const putOnBench = (id: string, reason: BenchReason) => bench.set(id, { reason, until: now() + BENCH_MS[reason] });
  const benched = (id: string): BenchReason | null => {
    const entry = bench.get(id);
    if (entry && entry.until > now()) return entry.reason;
    bench.delete(id);
    return null;
  };

  /** Where and how to call a channel, or the reason it cannot be called now. */
  const target = (channel: FreeChannel): { url: string; key?: string } | { missing: string } => {
    const key = channel.key ? deps.credential(channel.key) : undefined;
    if (channel.key && !key) return { missing: `missing credential ${channel.key}` };
    let base = channel.base;
    if (channel.accountKey) {
      const account = deps.credential(channel.accountKey);
      if (!account) return { missing: `missing credential ${channel.accountKey}` };
      base = base.replace("{account}", encodeURIComponent(account));
    }
    return { url: `${base}/chat/completions`, key };
  };

  /** Forward the upstream body from its first chunk, summing usage when it ends. */
  const forward = (channel: FreeChannel, upstream: Response, reader: ReadableStreamDefaultReader<Uint8Array>,
    first: Uint8Array, body: Record<string, unknown>): Response => {
    let tail = first.slice(-TAIL_BYTES);
    let sent = first.byteLength;
    let recorded = false;
    const account = () => {
      if (recorded) return;
      recorded = true;
      try {
        const estimate = Math.floor(JSON.stringify(body.messages ?? []).length / 4) + Math.floor(sent / 16);
        deps.usage.record(channel.id, extractUsage(tail), estimate, utcDay(now()));
      } catch (err) {
        // The count must never break an answer.
        log(`usage-error ${channel.id} ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(first); },
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) { account(); controller.close(); return; }
          sent += value.byteLength;
          const joined = new Uint8Array(tail.byteLength + value.byteLength);
          joined.set(tail);
          joined.set(value, tail.byteLength);
          tail = joined.slice(-TAIL_BYTES);
          controller.enqueue(value);
        } catch (err) {
          account();
          controller.error(err);
        }
      },
      async cancel() {
        account();
        await reader.cancel().catch(() => {});
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": upstream.headers.get("Content-Type") ?? "application/json",
        "X-Free-Router-Channel": channel.id,
      },
    });
  };

  async function chat(body: Record<string, unknown>): Promise<Response> {
    const chain = chainFor(typeof body.model === "string" ? body.model : undefined);
    const tried: string[] = [];
    for (const channel of chain) {
      const onBench = chain.length > 1 ? benched(channel.id) : null;
      if (onBench) { tried.push(`${channel.id}: benched (${onBench})`); continue; }
      const where = target(channel);
      if ("missing" in where) { tried.push(`${channel.id}: ${where.missing}`); continue; }
      if (!deps.usage.budgetTake(channel, body, utcDay(now()))) { tried.push(`${channel.id}: free budget of the day spent`); continue; }

      const payload: Record<string, unknown> = { ...body, model: channel.model };
      if (channel.base.includes("googleapis")) for (const field of GEMINI_REJECTED_FIELDS) delete payload[field];
      const data = JSON.stringify(payload);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: body.stream ? "text/event-stream" : "application/json",
        // Groq sits behind the Cloudflare WAF, which refuses generic library user agents with 403 (1010).
        "User-Agent": "free-router/1.0",
      };
      if (where.key) headers.Authorization = `Bearer ${where.key}`;

      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), firstByteBudgetMs(data.length));
      let upstream: Response;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let first: Uint8Array | undefined;
      try {
        upstream = await doFetch(where.url, { method: "POST", headers, body: data, signal: abort.signal });
        if (upstream.ok) {
          reader = (upstream.body ?? new Response("").body!).getReader();
          first = (await reader.read()).value ?? new Uint8Array();
        }
      } catch (err) {
        clearTimeout(timer);
        putOnBench(channel.id, "net");
        const why = err instanceof Error ? `${err.name} ${err.message.slice(0, 80)}` : String(err);
        tried.push(`${channel.id}: ${why}`);
        log(`fail ${channel.id} net ${why}`);
        continue;
      }
      clearTimeout(timer);

      if (!upstream.ok) {
        const status = upstream.status;
        const detail = (await upstream.text().catch(() => "")).slice(0, 300);
        if (status === 429 || status >= 500) {
          putOnBench(channel.id, status === 429 ? "429" : "5xx");
          tried.push(`${channel.id}: HTTP ${status}`);
          log(`fail ${channel.id} ${status} ${detail.slice(0, 120)}`);
          continue;
        }
        if (status === 401 || status === 403 || status === 404 || status === 410) {
          // Dead channel or expired key (NIM retired a model and answered 410 to
          // every request): an hour on the bench, and on to the next.
          putOnBench(channel.id, "dead");
          tried.push(`${channel.id}: HTTP ${status}`);
          log(`dead ${channel.id} ${status} ${detail.slice(0, 120)}`);
          continue;
        }
        if (status === 400 && /DEGRADED/i.test(detail)) {
          // NIM answers 400 "DEGRADED function cannot be invoked" for a model it has
          // taken down: the request is fine, the channel is not. Bench it and move on.
          putOnBench(channel.id, "5xx");
          tried.push(`${channel.id}: HTTP 400 degraded`);
          log(`degraded ${channel.id} ${detail.slice(0, 120)}`);
          continue;
        }
        if (status === 413) {
          // Too large for THIS channel (Groq: 7000 input tokens a minute): a channel
          // with a wider window serves it, so no bench for one that handles small requests.
          tried.push(`${channel.id}: HTTP 413`);
          log(`too-large ${channel.id} ${detail.slice(0, 120)}`);
          continue;
        }
        // A genuine 4xx: the request is wrong, and no other channel would save it.
        log(`client-error ${channel.id} ${status} ${detail.slice(0, 200)}`);
        return jsonResponse(status, { error: { message: `[${channel.id}] ${detail}` } });
      }

      // Gateways (Kilo) answer 200 and put the downstream error in the body, even as
      // the first SSE event: the first block is read before committing to the channel.
      const head = new TextDecoder().decode(first!.slice(0, 2048));
      if (head.includes('"error"') && !head.includes('"choices"')) {
        await reader!.cancel().catch(() => {});
        putOnBench(channel.id, "5xx");
        tried.push(`${channel.id}: error in the body`);
        log(`fail ${channel.id} body-error ${head.slice(0, 160).replace(/\n/g, " ")}`);
        continue;
      }
      log(`ok ${channel.id} ${body.stream ? "stream" : "json"}`);
      return forward(channel, upstream, reader!, first!, body);
    }
    log(`all-failed ${tried.join("; ")}`);
    return jsonResponse(503, { error: { message: `free-router: no free channel available. ${tried.join("; ")}` } });
  }

  return {
    chat,
    benched,
    models: () => ({
      object: "list",
      data: [
        { id: "free-auto", object: "model", owned_by: "free-router" },
        ...FREE_CHANNELS.map((channel) => ({ id: channel.id, object: "model" as const, owned_by: "free-router" })),
      ],
    }),
    usageReport: (day) => freeUsageReport(deps.usage, day ?? utcDay(now()), benched),
  };
}
