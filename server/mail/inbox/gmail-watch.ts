/**
 * THE `watch` OF THE GMAIL ADAPTER: Gmail push over a Pub/Sub PULL subscription (rule P1, optional op).
 *
 * Gmail publishes a notification to a Pub/Sub topic each time the mailbox changes (`users.watch`). The adapter opens
 * a pull subscription on that topic, so the machine needs no public address: the client always dials out. The
 * notification only carries a `historyId`; the cursor of `list` stays the truth, so every notification is just one
 * bell (`{"changed":true}`) that brings the next round forward. A notification that is lost or late costs the 60 s
 * round, never a message.
 *
 * `users.watch` expires after 7 days; it is renewed every day (the interval Google recommends) and always before the
 * first pull. The Pub/Sub and Gmail calls are injected, so the loop runs on fakes.
 */
export const RENEW_MS = 24 * 60 * 60 * 1000;

export interface PubsubPull {
  /** Long-polls the subscription: resolves with the ack ids of what it got (empty when the wait ran out). */
  pull(signal: AbortSignal): Promise<string[]>;
  ack(ackIds: string[]): Promise<void>;
}

export interface GmailWatchOptions {
  /** Calls `users.watch` on the topic (idempotent: it replaces the previous watch). */
  startWatch: () => Promise<void>;
  pubsub: PubsubPull;
  onBell: () => void;
  signal: AbortSignal;
  now?: () => number;
  renewMs?: number;
  /** Pause after an empty answer, so a subscription that answers at once never makes a tight loop. */
  idleMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export const IDLE_MS = 1000;

const sleepUnlessAborted = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done);
  });

/**
 * Runs until the signal aborts. A failed call ends it with the error: the supervisor of the core starts the
 * adapter again with a growing wait, and the 60 s round covers the gap.
 */
export async function runGmailWatch(options: GmailWatchOptions): Promise<void> {
  const now = options.now ?? Date.now;
  const renewMs = options.renewMs ?? RENEW_MS;
  let renewedAt = Number.NEGATIVE_INFINITY;
  while (!options.signal.aborted) {
    if (now() - renewedAt >= renewMs) {
      await options.startWatch();
      renewedAt = now();
    }
    let ackIds: string[];
    try { ackIds = await options.pubsub.pull(options.signal); } catch (error) {
      if (options.signal.aborted) return;
      throw error;
    }
    if (ackIds.length === 0) {
      await (options.sleep ?? sleepUnlessAborted)(options.idleMs ?? IDLE_MS, options.signal);
      continue;
    }
    // Ring first: the bell is what matters, and an ack that fails only brings the same notification again.
    options.onBell();
    await options.pubsub.ack(ackIds);
  }
}

export interface PubsubHttpOptions {
  /** `projects/<project>/subscriptions/<name>` */
  subscription: string;
  token: () => Promise<string>;
  fetcher?: typeof fetch;
}

/** The Pub/Sub REST pull and acknowledge calls, with a bearer token from the caller. */
export function createPubsubHttp(options: PubsubHttpOptions): PubsubPull {
  const doFetch = options.fetcher ?? fetch;
  const call = async (verb: "pull" | "acknowledge", body: unknown, signal?: AbortSignal): Promise<unknown> => {
    const response = await doFetch(`https://pubsub.googleapis.com/v1/${options.subscription}:${verb}`, {
      method: "POST",
      headers: { authorization: `Bearer ${await options.token()}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) throw new Error(`pubsub ${verb} answered ${response.status}`);
    return response.json();
  };
  return {
    async pull(signal) {
      const answer = (await call("pull", { maxMessages: 100 }, signal)) as { receivedMessages?: { ackId?: string }[] };
      return (answer.receivedMessages ?? []).flatMap((entry) => (entry.ackId ? [entry.ackId] : []));
    },
    async ack(ackIds) { await call("acknowledge", { ackIds }); },
  };
}
