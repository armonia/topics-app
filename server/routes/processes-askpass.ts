/**
 * The password channels of the runs in flight (CHAT-RUN-06), by processId.
 * Memory only: a run that outlives a restart of the server can no longer ask,
 * and its `sudo` fails as it would have without a channel.
 */
import { openAskpass, type Askpass } from "../lib/command-askpass";
import type { PasswordPrompt } from "../../shared/command-runs";

const channels = new Map<string, Askpass>();
// A server that leaves while a run waits takes its socket and helper with it.
process.on("exit", () => { for (const channel of channels.values()) channel.close(); });

export function openRunAskpass(processId: string, leader: () => number | null, onPassword: (processId: string, prompt: PasswordPrompt | null) => void): Askpass | null {
  const channel = openAskpass({ leader, onChange: (prompt) => onPassword(processId, prompt) });
  if (channel) channels.set(processId, channel);
  return channel;
}

export const runAskpass = (processId: string): Askpass | null => channels.get(processId) ?? null;

export function closeRunAskpass(processId: string): void {
  channels.get(processId)?.close();
  channels.delete(processId);
}
