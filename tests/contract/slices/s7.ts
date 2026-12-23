/** S7, machine, usage and dashboards: the first cases. */
import type { Target } from "../target";
import type { Case } from "../cases";

export function cases(_target: Target, _repo: string): Case[] {
  return [
    { name: "scripts of a session without any", method: "GET", path: "/api/sessions/contract/scripts", match: "value" },
  ];
}
