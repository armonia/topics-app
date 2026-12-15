/**
 * @covers MAIL-01
 * The Gmail `watch` loop and its Pub/Sub REST client, on fakes: renewal, bells, acks and the failure path.
 */
import { describe, expect, test } from "bun:test";
import { createPubsubHttp, runGmailWatch, type PubsubPull } from "./gmail-watch";

function fakePubsub(batches: string[][], onEmpty: () => void): PubsubPull & { acked: string[][] } {
  const acked: string[][] = [];
  return {
    acked,
    async pull() { const next = batches.shift(); if (next) return next; onEmpty(); return []; },
    async ack(ids) { acked.push(ids); },
  };
}

describe("runGmailWatch", () => {
  test("renews the watch before the first pull, rings once per batch and acks it", async () => {
    const stop = new AbortController();
    const calls: string[] = [];
    const pubsub = fakePubsub([["a"], ["b", "c"]], () => stop.abort());
    await runGmailWatch({ startWatch: async () => { calls.push("watch"); }, pubsub, onBell: () => calls.push("bell"), signal: stop.signal });
    expect(calls).toEqual(["watch", "bell", "bell"]);
    expect(pubsub.acked).toEqual([["a"], ["b", "c"]]);
  });

  test("pauses after an empty answer instead of pulling again at once", async () => {
    const stop = new AbortController();
    const sleeps: number[] = [];
    let pulls = 0;
    const pubsub: PubsubPull = { pull: async () => { pulls += 1; if (pulls === 3) stop.abort(); return []; }, ack: async () => {} };
    await runGmailWatch({ startWatch: async () => {}, pubsub, onBell: () => {}, signal: stop.signal, idleMs: 750, sleep: async (ms) => { sleeps.push(ms); } });
    expect(sleeps).toEqual([750, 750, 750]);
  });

  test("renews again once a day has passed, not before", async () => {
    const stop = new AbortController();
    let clockMs = 0;
    let renewals = 0;
    const pubsub = fakePubsub([["a"], ["b"], ["c"]], () => stop.abort());
    const original = pubsub.pull.bind(pubsub);
    pubsub.pull = async (signal) => { const out = await original(signal); clockMs += 12 * 3_600_000; return out; };
    await runGmailWatch({ startWatch: async () => { renewals += 1; }, pubsub, onBell: () => {}, signal: stop.signal, now: () => clockMs });
    // t=0 renews, t=12h does not, t=24h renews, t=36h does not
    expect(renewals).toBe(2);
  });

  test("a failed watch call ends the loop with the error", async () => {
    const stop = new AbortController();
    const pubsub = fakePubsub([], () => {});
    await expect(runGmailWatch({ startWatch: async () => { throw new Error("denied"); }, pubsub, onBell: () => {}, signal: stop.signal })).rejects.toThrow("denied");
  });

  test("an abort during the long poll ends it quietly", async () => {
    const stop = new AbortController();
    const pubsub: PubsubPull = { pull: (signal) => new Promise((_, reject) => { if (signal.aborted) reject(new Error("aborted")); signal.addEventListener("abort", () => reject(new Error("aborted"))); }), ack: async () => {} };
    const done = runGmailWatch({ startWatch: async () => {}, pubsub, onBell: () => {}, signal: stop.signal });
    stop.abort();
    await done;
  });
});

describe("createPubsubHttp", () => {
  test("pulls with the bearer token and acknowledges the ack ids", async () => {
    const seen: { url: string; auth: string | null; body: unknown }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(url.endsWith(":pull") ? { receivedMessages: [{ ackId: "x1" }, {}] } : {}));
    }) as unknown as typeof fetch;
    const client = createPubsubHttp({ subscription: "projects/p/subscriptions/s", token: async () => "tok", fetcher });
    const ids = await client.pull(new AbortController().signal);
    await client.ack(ids);
    expect(ids).toEqual(["x1"]);
    expect(seen.map((s) => s.url)).toEqual(["https://pubsub.googleapis.com/v1/projects/p/subscriptions/s:pull", "https://pubsub.googleapis.com/v1/projects/p/subscriptions/s:acknowledge"]);
    expect(seen[0]?.auth).toBe("Bearer tok");
    expect(seen[1]?.body).toEqual({ ackIds: ["x1"] });
  });

  test("a refusal is an error", async () => {
    const fetcher = (async () => new Response("no", { status: 403 })) as unknown as typeof fetch;
    const client = createPubsubHttp({ subscription: "projects/p/subscriptions/s", token: async () => "t", fetcher });
    await expect(client.pull(new AbortController().signal)).rejects.toThrow("403");
  });
});
