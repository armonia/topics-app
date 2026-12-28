import { request } from './apiBase';
import type { CommandRun as CommandRunInfo } from '../../../shared/command-runs';

/** A run of a command from the chat (CHAT-RUN-03): the server's row, one shape on both sides. */
export type { CommandRun as CommandRunInfo, PasswordPrompt } from '../../../shared/command-runs';

/**
 * The key of this window (CHAT-RUN-06): sent with Run, and then with every read
 * and answer of the password question, so that only this window sees the field.
 */
let runKey = '';
function windowRunKey(): string {
  if (runKey) return runKey;
  try { runKey = sessionStorage.getItem('topics:run-key') ?? ''; } catch { /* no storage: the key lives in memory */ }
  if (!runKey) {
    runKey = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');
    try { sessionStorage.setItem('topics:run-key', runKey); } catch { /* same */ }
  }
  return runKey;
}

/**
 * Can this app confirm with a passkey of its own device? Said with Run: away
 * from the computer the server then asks for that signature, not for a window
 * on the Mac. The desktop shell has no passkeys.
 */
function canSignHere(): boolean {
  const g = globalThis as { PublicKeyCredential?: unknown; __TAURI_INTERNALS__?: unknown; __TAURI__?: unknown };
  return !!g.PublicKeyCredential && !g.__TAURI_INTERNALS__ && !g.__TAURI__ && typeof navigator !== 'undefined' && !!navigator.credentials;
}

export const commandRunsApi = {
  async start(sessionKey: string, run: { messageId: string; blockKey: number; command: string }): Promise<{ runId: string; processId: string; cwd: string; startedAt: string }> {
    return request<{ runId: string; processId: string; cwd: string; startedAt: string }>(`/sessions/${encodeURIComponent(sessionKey)}/command-runs`, {
      method: 'POST',
      body: JSON.stringify({ ...run, askKey: windowRunKey() }),
      // The interface mark: only a click of the person's gets a password channel (CHAT-RUN-06).
      // `personGesture`: on a Mac, with a key registered, the Run itself takes a signature.
      headers: { 'X-Topics-Action-Origin': 'interface', ...(canSignHere() ? { 'X-Topics-Run-Confirm': 'passkey' } : {}) },
      personGesture: true,
    });
  },

  /** For each block of the message, its last run. */
  async list(sessionKey: string, messageId: string): Promise<CommandRunInfo[]> {
    const { runs } = await request<{ runs: CommandRunInfo[] }>(`/sessions/${encodeURIComponent(sessionKey)}/command-runs?messageId=${encodeURIComponent(messageId)}`, {
      headers: { 'X-Topics-Run-Key': windowRunKey() },
    });
    return runs;
  },

  /** The passkey of this device over the command shown, or its no (CHAT-RUN-06). */
  async confirm(sessionKey: string, runId: string, answer: { nonce: string } & Record<string, unknown>): Promise<void> {
    await request(`/sessions/${encodeURIComponent(sessionKey)}/command-runs/${encodeURIComponent(runId)}/confirm`, {
      method: 'POST',
      body: JSON.stringify(answer),
      headers: { 'X-Topics-Action-Origin': 'interface', 'X-Topics-Run-Key': windowRunKey() },
    });
  },

  /** The answer to a run's password field (CHAT-RUN-06). The password is in this body and nowhere else. */
  async answerPassword(sessionKey: string, runId: string, answer: { promptId: string; password?: string; cancel?: true }): Promise<void> {
    await request(`/sessions/${encodeURIComponent(sessionKey)}/command-runs/${encodeURIComponent(runId)}/password`, {
      method: 'POST',
      body: JSON.stringify(answer),
      // The interface mark, so no agent can answer; `personGesture`, so a phone may be asked to sign.
      headers: { 'X-Topics-Action-Origin': 'interface', 'X-Topics-Run-Key': windowRunKey() },
      personGesture: true,
    });
  },
};
