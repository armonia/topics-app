/**
 * S17, the pause for load: what a server answers about a hot computer. A test
 * server runs no heat ladder, so this is the calm computer and the refusals.
 *
 * @covers RUSTSRV-01
 */
import type { Target } from "../target";
import type { Case } from "../cases";

const person = { "x-topics-action-origin": "interface" };

export function cases(_target: Target, _repo: string): Case[] {
  const choice = (name: string, headers: Record<string, string>, body: unknown): Case => ({
    name, method: "POST", path: "/api/machine/heat/choice", headers, body, match: "value",
  });
  const resume = (name: string, headers: Record<string, string>, body: unknown): Case => ({
    name, method: "POST", path: "/api/machine/heat/resume", headers, body, match: "value",
  });
  return [
    {
      name: "a calm computer", method: "GET", path: "/api/machine/heat", match: "value",
      // The noun and the owner's name follow the computer under test.
      keep: (b: any) => { b.machine = typeof b.machine; b.ownerName = null; },
    },
    choice("a choice from no person", {}, { choice: "pause" }),
    choice("a choice that is neither", person, { choice: "maybe" }),
    choice("leave, with nothing to leave", person, { choice: "leave" }),
    resume("resume from no person", {}, { sessionKey: "topic:00000000" }),
    resume("resume without a session", person, {}),
    resume("resume a session nobody holds", person, { sessionKey: "topic:00000000" }),
    resume("resume everything from no person", {}, { all: true }),
    resume("resume everything that is held", person, { all: true }),
    resume("resume everything, not said with a true", person, { all: "yes" }),
  ];
}
