import { SKILL_STATES, type SkillState } from "./harness-startup";

/** The state a `skillOverrides` value stands for: no entry is `on`, a value the page does not offer is `null`. */
export function skillState(value: string | undefined): SkillState | null {
  if (value === undefined) return "on";
  return (SKILL_STATES as readonly string[]).includes(value) ? (value as SkillState) : null;
}
