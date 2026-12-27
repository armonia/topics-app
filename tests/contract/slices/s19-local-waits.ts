/**
 * S19, the wait of a chat for a fact of the machine (LOCALWAIT-01), from the
 * declaration to the one message in the chat, and the preflight of any route.
 *
 * Out of reach here: a process and a launchd job, whose answers belong to the
 * machine. They are held by the tests of each server.
 *
 * @covers LOCALWAIT-01
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Target } from "../target";
import { memory, type Case } from "../cases";

/** Asks `url` until `ready(body)` is true, in a process of its own: a path is built without waiting. */
const WAIT = `
const [url, ready] = process.argv.slice(1);
const test = new Function("b", "return " + ready);
for (const end = Date.now() + 25_000; Date.now() < end; await Bun.sleep(200)) {
  const res = await fetch(url);
  if (res.ok && test(await res.json())) process.exit(0);
}
process.exit(1);`;
const until = (url: string, ready: string) => execFileSync(process.execPath, ["-e", WAIT, url, ready], { stdio: "inherit" });

/** Keeps of a chat what the wakes wrote: the turn they open fails as this machine's provider does. */
const wakesOnly = (body: any) => {
  const words = body.messages.filter((m: any) => m.role === "user");
  for (const name of Object.keys(body)) delete body[name];
  body.wakes = words.map((m: any) => ({ content: m.content, marks: (m.blocks ?? []).map((b: any) => b.kind) }));
};

export function cases(target: Target, _repo: string): Case[] {
  const { kept, keep, later } = memory();
  const file = (name: string) => join(target.home, name);
  const own = () => `/api/sessions/${encodeURIComponent(kept.session!)}/local-waits`;
  const listed = () => `/api/local-waits?session_key=${encodeURIComponent(kept.session!)}`;
  const thread = () => `/api/topics/${kept.topic}/messages`;
  const post = (name: string, body: () => unknown, more: Pick<Partial<Case>, "keep" | "headers" | "match"> = {}) => later({ name, method: "POST", path: own, body, match: "value", ...more });
  const shell = { origin: "tauri://localhost", "access-control-request-method": "PUT" };

  return [
    { name: "no waits yet", method: "GET", path: "/api/local-waits", match: "value" },
    { name: "a chat", method: "POST", path: "/api/topics", body: { name: "Waiting" }, match: "shape", keep: keep("topic", (b) => b.id) },
    later({ name: "the chat's session", method: "GET", path: () => `/api/topics/${kept.topic}`, match: "keys", keep: keep("session", (b) => b.topic.sessionKey) }),
    { name: "a session nobody has", method: "POST", path: "/api/sessions/topic%3Anobody/local-waits", body: { path: "/x", expires_in_minutes: 5 }, match: "value" },

    post("nothing to wait for", () => ({ expires_in_minutes: 5 })),
    post("two things to wait for", () => ({ path: "/x", pid: 42, expires_in_minutes: 5 })),
    post("a relative path", () => ({ path: "x", expires_in_minutes: 5 })),
    post("a text and any change", () => ({ path: "/x", contains: "a", changed: true, expires_in_minutes: 5 })),
    post("an empty text", () => ({ path: "/x", contains: "", expires_in_minutes: 5 })),
    post("a text without a file", () => ({ pid: 42, contains: "a", expires_in_minutes: 5 })),
    post("the first process", () => ({ pid: 1, expires_in_minutes: 5 })),
    post("half a process", () => ({ pid: 42.5, expires_in_minutes: 5 })),
    post("a label with a space", () => ({ launchd_label: "a b", expires_in_minutes: 5 })),
    post("no deadline", () => ({ path: "/x" })),
    post("a deadline that is no time", () => ({ path: "/x", expires_at: "soon" })),
    post("a deadline already past", () => ({ path: "/x", expires_at: "2020-01-01T00:00:00.000Z" })),
    post("a deadline too far", () => ({ path: "/x", expires_in_minutes: 43_201 })),
    post("already there", () => ({ path: target.home, expires_in_minutes: 5 })),
    { name: "an event already there leaves no wait", method: "GET", path: "/api/local-waits", match: "value" },

    post("a file that will appear", () => ({ path: file("appears.txt"), expires_in_minutes: 5 })),
    later({ name: "it is listed", method: "GET", path: listed, match: "value" }),
    { name: "another chat has none", method: "GET", path: "/api/local-waits?session_key=topic%3Anobody", match: "value" },
    later({
      name: "it appeared: the wait is over", method: "GET", match: "value", path: () => {
        writeFileSync(file("appears.txt"), "x");
        until(target.base + listed(), "b.waits.length === 0");
        return listed();
      },
    }),
    later({
      name: "the chat got one message", method: "GET", match: "value", keep: wakesOnly, path: () => {
        until(target.base + thread(), "b.messages.some((m) => m.role === 'user')");
        Bun.sleepSync(5_000); // allow-sleep: two more rounds, in which a second message would arrive
        return thread();
      },
    }),

    post("a text that never comes", () => ({ path: file("appears.txt"), contains: "DONE", expires_in_minutes: 0.05 })),
    later({
      name: "the deadline says what was seen last", method: "GET", match: "value", keep: wakesOnly, path: () => {
        until(target.base + thread(), "b.messages.filter((m) => m.role === 'user').length > 1");
        return thread();
      },
    }),

    post("one its chat withdraws", () => ({ path: file("never"), changed: true, expires_in_minutes: 5 }), { keep: keep("mine", (b) => b.waitId) }),
    later({ name: "another chat cannot withdraw it", method: "DELETE", path: () => `/api/sessions/topic%3Anobody/local-waits/${kept.mine}`, match: "value" }),
    later({ name: "its chat withdraws it", method: "DELETE", path: () => `${own()}/${kept.mine}`, match: "value" }),
    later({ name: "withdrawn twice", method: "DELETE", path: () => `${own()}/${kept.mine}`, match: "value" }),
    later({ name: "its chat withdraws one not there", method: "DELETE", path: () => `${own()}/nothing`, match: "value" }),
    post("one the screen withdraws", () => ({ path: file("never"), expires_in_minutes: 5 }), { keep: keep("screen", (b) => b.waitId) }),
    later({ name: "the screen withdraws it", method: "DELETE", path: () => `/api/local-waits/${kept.screen}`, match: "value" }),
    { name: "the screen withdraws one not there", method: "DELETE", path: "/api/local-waits/nothing", match: "value" },
    { name: "none is left", method: "GET", path: "/api/local-waits", match: "value" },

    { name: "preflight of the project icons", method: "OPTIONS", path: "/api/projects/icon-versions", headers: { ...shell, "access-control-request-headers": "x-client-id" }, match: "value" },
    { name: "preflight of the app settings", method: "OPTIONS", path: "/api/app-settings", headers: shell, match: "value" },
    { name: "preflight of the local waits", method: "OPTIONS", path: "/api/local-waits", headers: shell, match: "value" },
    { name: "preflight from another origin", method: "OPTIONS", path: "/api/app-settings", headers: { ...shell, origin: "http://localhost:3000" }, match: "value" },
    { name: "options without an origin", method: "OPTIONS", path: "/api/projects/icon-versions", match: "value" },
  ];
}
