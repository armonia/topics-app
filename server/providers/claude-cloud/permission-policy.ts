// What Topics answers when a cloud session asks to use a tool. Cards run unattended, so
// ordinary work (Bash, Edit, git push) is allowed; only tools that need a person's words
// are refused, and the card's thread carries the question instead of the Claude app.

const NEEDS_PERSON = new Set(["AskUserQuestion", "ExitPlanMode"]);

export interface PermissionVerdict {
  allow: boolean;
  message?: string;
  /** True when a person has to answer: the caller writes it in the card's thread. */
  needsPerson?: boolean;
}

export function decideCloudPermission(toolName: string): PermissionVerdict {
  if (NEEDS_PERSON.has(toolName)) {
    return {
      allow: false,
      needsPerson: true,
      message: "No person is watching this session live: do not wait for an answer, pick the most reasonable option and say it in your final message.",
    };
  }
  return { allow: true };
}
