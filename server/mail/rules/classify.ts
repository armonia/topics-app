/**
 * THE CHEAP MODEL OF THE RULES (rule P9), as a command the mailbox declares.
 *
 * The model sees the headers and the short extract the receiving round already stored, and nothing else:
 * never the body (the table has no column for it). `modelRequest` is the ONE place that builds what goes out,
 * so a test can pin the exact list of fields.
 */
import { createSpawnAdapter, type AdapterRunner } from "../../../scripts/mail-adapters/lib/delivery-adapter";
import { withoutGatewayToken } from "../../../scripts/lib/bridge/child-env";
import type { Mailbox } from "../../../scripts/mail-adapters/lib/mailboxes";
import { isCriticalSubject } from "./prefilter";
import type { OwedMessage } from "./store";

export const CLASSIFY_TIMEOUT_MS = 30_000;

export interface ModelRequest { op: "classify"; classes: string[]; from: string; to: string[]; subject: string; snippet: string; sentAt: string | null; critical: boolean }

export function modelRequest(message: OwedMessage, classes: string[]): ModelRequest {
  return { op: "classify", classes, from: message.from, to: message.to, subject: message.subject, snippet: message.snippet, sentAt: message.sentAt, critical: isCriticalSubject(message.subject) };
}

/** The class the model gives, or null when it answered nothing usable: no class, so no class rule fires. */
export type Classify = (box: Mailbox, message: OwedMessage, classes: string[]) => Promise<string | null>;

export function commandClassifier(runner: AdapterRunner = createSpawnAdapter({ timeoutMs: CLASSIFY_TIMEOUT_MS, pipeGraceMs: 2_000 })): Classify {
  return async (box, message, classes) => {
    const model = box.classifier;
    if (!model) return null;
    const executable = model.argv[0] ?? "";
    const resolved = executable.includes("/") || executable.includes("\\") ? executable : Bun.which(executable);
    if (!resolved) throw new Error(`the model command "${executable}" was not found`);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(withoutGatewayToken(process.env))) if (typeof value === "string") env[name] = value;
    Object.assign(env, model.env, { TOPICS_MAILBOX: box.name });
    const result = await runner({ argv: [resolved, ...model.argv.slice(1)], env, stdin: JSON.stringify(modelRequest(message, classes)) });
    if (result.timedOut || result.exitCode !== 0) throw new Error("the model command failed");
    try {
      const answer = (JSON.parse(result.stdout) as { class?: unknown }).class;
      return typeof answer === "string" && classes.includes(answer.toLowerCase()) ? answer.toLowerCase() : null;
    } catch { return null; }
  };
}
