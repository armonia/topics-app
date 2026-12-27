/**
 * The heat of the computer (`/api/machine/heat*`): what is read, and the two
 * controls that only a person has.
 *
 * NOT RECORDED: a hot computer. The ladder needs a minute of real load, and its
 * figures are the machine's: `server/services/machine-heat.test.ts` and the tests
 * of `native/server-metering/src/machine/heat` hold it on a fake one.
 */
import type { Target } from "../target";
import type { Case } from "../cases";

const HEAT = "/api/machine/heat";
const person = { "X-Topics-Action-Origin": "interface" };
const agent = { "X-Topics-Session-Token": "an-agent" };

export function cases(_target: Target, _repo: string): Case[] {
  const post = (name: string, path: string, body: unknown, headers: Record<string, string>): Case => ({ name, method: "POST", path: `${HEAT}/${path}`, body, headers, match: "value" });
  return [
    { name: "a calm computer", method: "GET", path: HEAT, match: "value" },
    post("an agent does not choose what is paused", "choice", { choice: "pause" }, agent),
    post("a choice that is none", "choice", { choice: "wait" }, person),
    post("a choice without a body", "choice", undefined, person),
    post("a choice nobody asked for", "choice", { choice: "leave" }, person),
    post("an agent does not lift its own wait", "resume", { sessionKey: "topic:none" }, agent),
    post("resume without a session", "resume", {}, person),
    post("resume a session that waits for nothing", "resume", { sessionKey: "topic:none" }, person),
    { name: "the reading does not take a POST", method: "POST", path: HEAT, body: {}, headers: person, match: "value" },
    { name: "the choice is not read", method: "GET", path: `${HEAT}/choice`, match: "value" },
  ];
}
