/**
 * S18, the other end of a message between sessions: what a chat or a sub-agent is
 * today, and the rows one chat wrote in another (CHAT-AGENTMSG-04). A row needs a
 * turn, which needs a model: the rows themselves are held by the tests of each server.
 *
 * @covers CHAT-AGENTMSG-04
 */
import type { Target } from "../target";
import { memory, type Case } from "../cases";

export function cases(_target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  const peers = "/api/session-peers";
  return [
    { name: "nobody asked for", method: "GET", path: peers, match: "value" },
    { name: "ends that are gone", method: "GET", path: `${peers}?topics=never-was,never-was,&agents=nobody`, match: "value" },
    { name: "a chat on a project", method: "POST", path: "/api/topics", body: { name: "Design", projectPath: repo }, match: "shape", keep: keep("project", (b) => b.id) },
    { name: "a chat alone", method: "POST", path: "/api/topics", body: { name: "Closing" }, match: "shape", keep: keep("alone", (b) => b.id) },
    later({ name: "the chat of a project", method: "GET", path: () => `${peers}?topics=${kept.project}`, match: "value" }),
    later({ name: "a chat with no project", method: "GET", path: () => `${peers}?topics=${kept.alone}&agents=${kept.alone}`, match: "value" }),
    later({ name: "it is archived", method: "DELETE", path: () => `/api/topics/${kept.alone}`, body: () => ({ archived: true }), match: "keys" }),
    later({ name: "an archived end says so", method: "GET", path: () => `${peers}?topics=${kept.alone}`, match: "value" }),
    { name: "received without a sender", method: "GET", path: `${peers}/received?to=b&text=x`, match: "value" },
    { name: "received without a receiver", method: "GET", path: `${peers}/received?from=a`, match: "value" },
    later({ name: "nothing was written there", method: "GET", path: () => `${peers}/received?from=${kept.project}&to=${kept.alone}&text=hello`, match: "value" }),
  ];
}
