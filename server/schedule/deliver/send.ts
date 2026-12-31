/**
 * SEND ONE TEXT THROUGH THE ADAPTER, ONCE (rules R22 and R23).
 *
 * The register gives the send its key (`claim`), and `delivering` is on disk
 * before the adapter is called. A try is repeated only when the adapter exits
 * by itself with a non-zero code, three times at most; a timeout or a signal
 * closes the send as `unknown` at once, and anything that may have gone out
 * is never sent again. What an adapter wrote on stderr is kept as the detail of
 * a failure and goes nowhere else.
 */
import { adapterCall, spawnAdapter, type AdapterRunner, type AdapterValues } from "../../../scripts/mail-adapters/lib/delivery-adapter";
import type { DeliveryRegistry, DeliveryState } from "./registry";
import type { AdapterConfig, DeliverySettings } from "../../../server/schedule/deliver/settings";
import { quietSkip } from "../../../scripts/lib/db/quiet-mode";

export const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 2_000;

const DESTINATION_PLACEHOLDER = /\{(channel|chat|thread)\}/;
const hasDestination = (values: { channel: string; chat: string; thread: string }) => !!(values.channel || values.chat || values.thread);
const adapterTakesDestination = (adapter: AdapterConfig) => [...adapter.argv, ...Object.values(adapter.env)].some((item) => DESTINATION_PLACEHOLDER.test(item));

export interface SendRequest {
  key: string;
  kind: string;
  text: string;
  values: Omit<AdapterValues, "key">;
}

export interface SenderOptions {
  registry: DeliveryRegistry;
  settings: () => DeliverySettings;
  runner?: AdapterRunner;
  env?: Record<string, string | undefined>;
  wait?: (ms: number) => Promise<void>;
}

export function createSender(options: SenderOptions) {
  const runner = options.runner ?? spawnAdapter;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const { registry } = options;

  /** Returns the state the send ended in; a key that was already claimed returns the state it has. */
  async function send(request: SendRequest): Promise<DeliveryState> {
    // The owner's channels (the delivery adapter) all leave through here; quiet mode claims no key and sends nothing.
    if (quietSkip("owner channel delivery")) return "not_delivered";
    const adapter = options.settings().adapter;
    if (!adapter) {
      registry.record(request.key, request.kind, "not_delivered", "No delivery adapter is configured.");
      return registry.get(request.key)?.state ?? "not_delivered";
    }
    // A destination nobody can pass to the command would be sent nowhere, or to the wrong place: refused, and said.
    if (hasDestination(request.values) && !adapterTakesDestination(adapter)) {
      registry.record(request.key, request.kind, "not_delivered", "The adapter has no {channel}, {chat} or {thread} placeholder, so it cannot be told the destination this job names.");
      return registry.get(request.key)?.state ?? "not_delivered";
    }
    if (!registry.claim(request.key, request.kind)) return registry.get(request.key)?.state ?? "unknown";
    let detail = "";
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) await wait(RETRY_DELAY_MS * (attempt - 1));
      registry.beginAttempt(request.key);
      try {
        const call = adapterCall(adapter, { ...request.values, key: request.key }, request.text, options.env);
        const result = await runner(call);
        // A timeout or a signal is not a refusal: the adapter may have sent already, and a repeat could send twice (R23).
        if (result.timedOut || result.signalCode) {
          const why = result.timedOut ? "went over its time limit" : `was stopped by ${result.signalCode}`;
          registry.finish(request.key, "unknown", `The adapter ${why}: it may have gone out.`);
          return "unknown";
        }
        if (result.exitCode === 0) { registry.finish(request.key, "delivered"); return "delivered"; }
        detail = `Exit code ${result.exitCode}: ${result.stderr.trim().split("\n").pop() ?? ""}`.slice(0, 300);
      } catch (error) {
        detail = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      }
    }
    registry.finish(request.key, "delivery_failed", detail);
    return "delivery_failed";
  }
  return Object.assign(send, { registry });
}

export type Sender = ((request: SendRequest) => Promise<DeliveryState>) & { registry: DeliveryRegistry };
