/** The wait for a GitHub pull request event, kept out of `tool-catalog.ts` (`check:bloat` counts its lines). */
export const PR_WAIT_TOOLS = [
{
  name: "wait_for_pr",
  description:
    "Declare that this chat resumes when a GitHub pull request reaches an event, instead of polling it with long commands. `until`: merged (landed), dequeued (thrown out of the merge queue) or checks_done (no check of the head commit is queued or running any more). The outcome on checks is the required checks' one, and the message names every check that is not green. A merged or closed pull request ends any wait. The deadline is required (at most 30 days). The server watches GitHub and gives you ONE message in this chat with the outcome and the last queue state, or when the deadline passes. No model turn runs while it waits: end your turn after calling it.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/name of the repository." },
      number: { type: "number", description: "The pull request number." },
      until: { type: "string", enum: ["merged", "dequeued", "checks_done"], description: "The event to wait for." },
      expires_at: { type: "string", description: "The deadline as an ISO time." },
      expires_in_minutes: { type: "number", description: "The deadline as minutes from now, instead of expires_at." },
    },
    required: ["repo", "number", "until"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
},
{
  name: "cancel_pr_wait",
  description: "Withdraw a wait made with wait_for_pr: no wake follows. Also works after it fired, while its message has not reached this chat yet.",
  inputSchema: { type: "object", properties: { wait_id: { type: "string", description: "The id wait_for_pr returned." } }, required: ["wait_id"] },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
},
] as const;
