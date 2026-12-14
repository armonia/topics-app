#!/usr/bin/env bun
// Reference mailbox adapter for Gmail on the `gws` CLI. Run by the inbox round as
// the command of a mailbox: JSON request on stdin, JSON answer on stdout (see
// server/mail/inbox/contract.ts). `list` and `watch` are implemented. The `gws` binary is
// found on the PATH, or at TOPICS_GWS_CLI. Configuration it needs, such as the
// credentials directory, comes from the mailbox's `adapter.env`.
import { createGmailList, type GwsCall } from "../../server/mail/inbox/gmail-adapter";
import { createPubsubHttp, runGmailWatch } from "../../server/mail/inbox/gmail-watch";

const gws: GwsCall = async (resource, method, params) => {
  const cli = process.env.TOPICS_GWS_CLI?.trim() || "gws";
  const child = Bun.spawn([cli, "gmail", "users", resource, method, "--params", JSON.stringify(params)], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`gws ${resource} ${method} exited with ${code}: ${err.slice(0, 200)}`);
  return JSON.parse(out) as unknown;
};

const request = JSON.parse(await new Response(Bun.stdin.stream()).text()) as { op?: string; cursor?: string | null; sinceMs?: number; limit?: number };

// `watch`: Gmail push over a Pub/Sub pull subscription. Configuration, all from the mailbox's `adapter.env`:
//   TOPICS_GMAIL_PUBSUB_TOPIC         projects/<project>/topics/<name>, the topic Gmail may publish to
//   TOPICS_GMAIL_PUBSUB_SUBSCRIPTION  projects/<project>/subscriptions/<name>, a pull subscription on that topic
//   TOPICS_GMAIL_PUBSUB_TOKEN_CMD     command that prints an access token for Pub/Sub (default: gcloud auth print-access-token)
async function watch(): Promise<void> {
  const topic = process.env.TOPICS_GMAIL_PUBSUB_TOPIC?.trim();
  const subscription = process.env.TOPICS_GMAIL_PUBSUB_SUBSCRIPTION?.trim();
  if (!topic || !subscription) {
    console.error("watch needs TOPICS_GMAIL_PUBSUB_TOPIC and TOPICS_GMAIL_PUBSUB_SUBSCRIPTION");
    process.exit(2);
  }
  const tokenCommand = (process.env.TOPICS_GMAIL_PUBSUB_TOKEN_CMD?.trim() || "gcloud auth print-access-token").split(/\s+/);
  let cached: { value: string; at: number } | null = null;
  const token = async () => {
    // Access tokens live one hour: ask again after 40 minutes.
    if (cached && Date.now() - cached.at < 40 * 60_000) return cached.value;
    const child = Bun.spawn(tokenCommand, { stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0 || !out.trim()) throw new Error(`the token command exited with ${code}`);
    cached = { value: out.trim(), at: Date.now() };
    return cached.value;
  };
  const cli = process.env.TOPICS_GWS_CLI?.trim() || "gws";
  const startWatch = async () => {
    const child = Bun.spawn([cli, "gmail", "users", "watch", "--params", JSON.stringify({ userId: "me" }), "--json", JSON.stringify({ topicName: topic, labelIds: ["INBOX"], labelFilterBehavior: "INCLUDE" })], { stdout: "pipe", stderr: "pipe" });
    const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`gws users watch exited with ${code}: ${err.slice(0, 200)}`);
  };
  await runGmailWatch({
    startWatch,
    pubsub: createPubsubHttp({ subscription, token }),
    onBell: () => process.stdout.write('{"changed":true}\n'),
    signal: new AbortController().signal,
  });
}

if (request.op === "watch") {
  await watch();
  process.exit(0);
}
if (request.op !== "list") {
  console.error(`unsupported op: ${request.op}`);
  process.exit(2);
}
const answer = await createGmailList(gws)({ cursor: request.cursor ?? null, sinceMs: Number(request.sinceMs), limit: Number(request.limit ?? 100) });
process.stdout.write(JSON.stringify(answer));
