// Did GitHub refuse the session's push? Read from the output of the `git push` calls themselves.

import type { CloudEvent } from "./api";

/**
 * What git itself prints when GitHub refuses a push for lack of write access. Read ONLY in the
 * output of a `git push` the session ran: its closing summary may cite a 403 for any reason
 * (a test, an API call), and that alone took a good account off a repository for six hours.
 */
const PUSH_DENIED = /requested URL returned error: 403|remote: Permission to \S+ denied|Write access to repository not granted/i;
const GIT_PUSH = /\bgit\b[^\n;&|]*\bpush\b/;

/** Ids of the session's `git push` calls, and whether GitHub refused one of them. */
export interface PushWatch {
  pushCalls: Set<string>;
  pushDenied: boolean;
}

export function watchPush(run: PushWatch, ev: CloudEvent): void {
  if (ev.type !== "assistant" && ev.type !== "user") return;
  const content = (ev.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return;
  for (const b of content as Array<Record<string, unknown>>) {
    if (b.type === "tool_use" && typeof b.id === "string") {
      const command = (b.input as { command?: unknown } | undefined)?.command;
      if (typeof command === "string" && GIT_PUSH.test(command)) run.pushCalls.add(b.id);
    } else if (b.type === "tool_result" && typeof b.tool_use_id === "string" && run.pushCalls.has(b.tool_use_id)) {
      // No `is_error` check: `git push 2>&1 | tail` exits 0 on a refusal.
      if (PUSH_DENIED.test(JSON.stringify(b.content ?? ""))) run.pushDenied = true;
    }
  }
}
