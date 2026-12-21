/**
 * A one-time code on the owner's verified channel (card b08e24b5).
 *
 * Registering the person's first key, or replacing one whose private half is lost, cannot be proven by a
 * signature. It is proven by a code the server sends where a process of the same user cannot read it: the
 * phone of the owner. The channel is configuration, never code: `TOPICS_PERSON_KEY_CODE_COMMAND` is a shell
 * command that receives the code on its STDIN (not in argv or env, which `ps` shows to every process of the
 * user) and delivers it however the installation likes. No command, no channel: nothing is sent and a code
 * can never be valid.
 */
import { createHash, randomInt, timingSafeEqual } from "node:crypto";

const CODE_TTL_MS = 10 * 60_000;
const RESEND_AFTER_MS = 30_000;
const MAX_TRIES = 5;

interface Pending { hash: Buffer; expires: number; tries: number; sentAt: number }
let pending: Pending | null = null;

const digest = (code: string): Buffer => createHash("sha256").update(code).digest();

export function codeChannelConfigured(): boolean {
  return !!process.env.TOPICS_PERSON_KEY_CODE_COMMAND?.trim();
}

export type PersonKeyCodeSendOutcome = { ok: true } | { ok: false; status: number; error: string };

/** Makes a fresh code and hands it to the configured channel. The code is never returned to the caller. */
export async function sendPersonKeyCode(now: number = Date.now()): Promise<PersonKeyCodeSendOutcome> {
  const command = process.env.TOPICS_PERSON_KEY_CODE_COMMAND?.trim();
  if (!command) return { ok: false, status: 501, error: "no verified channel is configured for the confirmation code" };
  if (pending && now - pending.sentAt < RESEND_AFTER_MS) return { ok: false, status: 429, error: "a code was sent a moment ago: wait before asking again" };
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  try {
    const proc = Bun.spawn({ cmd: process.platform === "win32" ? ["cmd", "/d", "/s", "/c", `"${command}"`] : ["/bin/sh", "-c", command], stdin: new Blob([code]), stdout: "ignore", stderr: "ignore", timeout: 15_000 });
    if ((await proc.exited) !== 0) return { ok: false, status: 502, error: "the channel did not deliver the code" };
  } catch { return { ok: false, status: 502, error: "the channel did not deliver the code" }; }
  pending = { hash: digest(code), expires: now + CODE_TTL_MS, tries: 0, sentAt: now };
  return { ok: true };
}

/** True once for the code that was sent; a wrong guess spends one of five tries, then the code is void. */
export function consumePersonKeyCode(code: unknown, now: number = Date.now()): boolean {
  if (!pending || typeof code !== "string" || now > pending.expires) return false;
  pending.tries += 1;
  const ok = /^\d{6}$/.test(code) && timingSafeEqual(pending.hash, digest(code));
  if (ok || pending.tries >= MAX_TRIES) pending = null;
  return ok;
}

/** @internal test-only reset of the pending code */
export function resetPersonKeyCodeForTests(): void { pending = null; }
