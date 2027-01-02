import { useEffect, useState } from 'react';
import { chatApi } from '../../lib/apiChat';
import { apiFetch } from '../../lib/shell/net';
import type { CommandHostView } from '../../../../shared/types';

/** A server that does not answer must not hold the panel: past this the answer goes with no approval. */
const ASK_MS = 5000;

async function deviceSigns(): Promise<boolean> {
  try {
    // Loaded only for an option that approves a command: no other question needs the signing code.
    const { deviceCanSign } = await import('../../lib/shell/passkey');
    return await Promise.race([deviceCanSign(apiFetch), new Promise<boolean>((done) => setTimeout(() => done(false), ASK_MS))]);
  } catch {
    return false;
  }
}

/** What a click on an option with a command can do from here (AGENT-PERMIT-01). */
export interface Approval {
  signs: boolean;
  /** The commands that are an `ssh`, each with where it lands. */
  hosts: CommandHostView[];
}

const NOTHING_ASKED: Approval = { signs: true, hosts: [] };

/** Where the `ssh` of an option lands, or nothing for any other command. One the server did not name cannot be read. */
export const hostOf = (approval: Approval, command: string): CommandHostView | undefined =>
  /^\s*ssh\s/.test(command) ? approval.hosts.find((h) => h.command === command) ?? { command, refused: 'unreadable' } : undefined;

/** What this answer approves of the options pressed, as the panel drew it: the commands, and where each `ssh` lands. */
export function approvable(approval: Approval, pressed: (string | undefined)[]): { approves: string[]; lands: string[] } {
  const approves = pressed.filter((command): command is string => approval.signs && !!command && !hostOf(approval, command)?.refused);
  const lands = approves.flatMap((command) => hostOf(approval, command) ?? []).map((at) => `${at.user}@${at.host}:${at.port}`);
  return { approves, lands };
}

/** `undefined` until it is known: nothing is sent before. */
export function useApproval(commands: (string | undefined)[], sessionKey: string | undefined, toolCallId: string): Approval | undefined {
  const asks = commands.some(Boolean);
  const key = JSON.stringify([sessionKey, toolCallId, commands]);
  const [read, setRead] = useState<{ key: string; approval: Approval }>();
  useEffect(() => {
    if (!asks) return;
    let live = true;
    const [chat, call, all] = JSON.parse(key) as [string | undefined, string, string[]];
    const hosts = chat && all.some((c) => /^\s*ssh\s/.test(c ?? '')) ? chatApi.commandHosts(chat, call).then((r) => r.hosts).catch(() => []) : [];
    void Promise.all([deviceSigns(), hosts]).then(([signs, at]) => { if (live) setRead({ key, approval: { signs, hosts: at } }); });
    return () => { live = false; };
  }, [asks, key]);
  if (!asks) return NOTHING_ASKED;
  return read?.key === key ? read.approval : undefined;
}

/** The message of a rejected submit: `{ status, message }` on HTTP errors, but anything can be thrown. */
export function errorMessage(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as { message?: unknown }).message;
    if (typeof m === 'string') return m;
  }
  return undefined;
}
