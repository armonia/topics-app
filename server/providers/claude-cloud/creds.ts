// Credentials for the sessions API: the OAuth token of the account logged into Claude Code
// (Keychain) or, with `account`, that of a vdm account, which vdm renews by itself.
// Re-read on every call because the token rotates; never printed.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cloudApiIsReal, type CloudCredentials } from "./api";
import { runBounded } from "../../../scripts/lib/git/bounded-spawn";
import { createSecretCache, isLastingAnswer, keychainStamp, readSecretFile } from "../../../scripts/lib/auth/secret-cache";
import { defaultKeychainUnlocked } from "../../../scripts/lib/auth/keychain-unlocked";
import { keychainLockedOut } from "../../../scripts/lib/auth/auth";

interface OAuthBlob {
  accessToken: string;
}

interface Found { exitCode: number | null; stdout: string; timedOut?: boolean }
const found = createSecretCache<Found>();
const keychainLocked = (): boolean => defaultKeychainUnlocked() === false;

/** `security find-generic-password … -w`, run again only when the Keychain changed; never on a locked one. */
async function findSecret(service: string): Promise<Found> {
  const stamp = keychainStamp();
  const hit = found.get(service, stamp, keychainLocked);
  if (hit) return hit;
  if (keychainLocked()) return { exitCode: null, stdout: "" };
  const r = await runBounded(["security", "find-generic-password", "-s", service, "-w"], { stdout: "pipe", stderr: "ignore", timeoutMs: 10_000 });
  if (isLastingAnswer(r.exitCode)) found.set(service, stamp, r);
  return r;
}

async function keychainOAuth(): Promise<OAuthBlob> {
  if (process.env.TOPICS_CREDENTIALS_KEYCHAIN === "0") throw new Error("Portachiavi spento per questo processo (TOPICS_CREDENTIALS_KEYCHAIN=0)");
  const r = await findSecret("Claude Code-credentials");
  if (r.exitCode !== 0) throw new Error("voce «Claude Code-credentials» assente nel Portachiavi");
  return JSON.parse(r.stdout).claudeAiOauth as OAuthBlob;
}

const ACCOUNTS_DIR = () => join(homedir(), ".claude/account-switcher/accounts");

function accountOAuth(account: string): OAuthBlob {
  const p = join(ACCOUNTS_DIR(), `${account}.json`);
  return JSON.parse(readSecretFile(p)).claudeAiOauth as OAuthBlob;
}

// The sessions API wants both: an inference-only token (setup-token) gets 403 on the profile
// and the node went offline in silence (09/11/2026, auto-2).
export const SESSION_SCOPES = ["user:profile", "user:sessions:claude_code"];

function scopesOf(account: string, dir: string): string[] | null {
  try {
    const j = JSON.parse(readSecretFile(join(dir, `${account}.json`)));
    return (j.claudeAiOauth?.scopes ?? j.scopes ?? []) as string[];
  } catch {
    return null;
  }
}

const logged = new Set<string>();

const hasSessionScopes = (s: string[] | null) => !!s && SESSION_SCOPES.every((x) => s.includes(x));

/** Picks the account to use: the configured one if it can open sessions, else the first vdm
 *  account that can, else the Keychain login (undefined). Logs every substitution. */
export function resolveCloudAccount(
  wanted: string | undefined,
  dir: string = ACCOUNTS_DIR(),
  log: (m: string) => void = (m) => console.warn(m),
): string | undefined {
  if (!wanted) return undefined;
  if (hasSessionScopes(scopesOf(wanted, dir))) return wanted;
  let others: string[] = [];
  try {
    others = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
  } catch { /* unreadable creds dir = no alternative accounts */ }
  const alt = others.find((a) => a !== wanted && hasSessionScopes(scopesOf(a, dir)));
  const msg = `[claude-cloud] account ${wanted} senza scope ${SESSION_SCOPES.join("+")}: uso ${alt ?? "il login del Portachiavi"}`;
  // Credentials are re-read on every call: say it once per change, not every heartbeat.
  if (!logged.has(msg)) {
    logged.add(msg);
    log(msg);
  }
  return alt;
}

/** Dedicated login folders (`CLAUDE_CONFIG_DIR=<dir> claude auth login --claudeai`), colon separated. Empty = none. */
export function cloudConfigDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.TOPICS_CLAUDE_CLOUD_CONFIG_DIRS ?? "").split(":").map((d) => d.trim()).filter(Boolean);
}

export interface DirLogin {
  dir: string;
  accessToken: string;
  scopes: string[];
  expiresAt: number | null;
}

/** Keychain service where the macOS CLI keeps the login of a CLAUDE_CONFIG_DIR: the default name plus the
 *  first 8 hex of sha256(dir), measured 06/12/2026 on CLI 2.1.336 against a real dedicated login. */
export function dirKeychainService(dir: string): string {
  return `Claude Code-credentials-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`;
}

function keychainDirBlob(dir: string): string | null {
  if (process.platform !== "darwin" || process.env.TOPICS_CREDENTIALS_KEYCHAIN === "0") return null;
  const service = dirKeychainService(dir);
  const stamp = keychainStamp();
  const hit = found.get(service, stamp, keychainLocked);
  if (hit) return hit.exitCode === 0 ? hit.stdout : null;
  if (keychainLocked()) return null;
  try {
    const stdout = execFileSync("security", ["find-generic-password", "-s", dirKeychainService(dir), "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    });
    found.set(service, stamp, { exitCode: 0, stdout });
    return stdout;
  } catch (e) {
    if ((e as { status?: number }).status === 44) found.set(service, stamp, { exitCode: 44, stdout: "" });
    return null;
  }
}

/** `keychainDirBlob` without stopping the loop: a deadline, and `null` when the Keychain does not answer in time. */
async function keychainDirBlobAsync(dir: string): Promise<string | null> {
  if (process.platform !== "darwin" || process.env.TOPICS_CREDENTIALS_KEYCHAIN === "0") return null;
  const r = await findSecret(dirKeychainService(dir));
  if (r.timedOut) console.warn("[claude-cloud] Keychain read skipped: no answer within 10 s");
  return r.exitCode === 0 ? r.stdout : null;
}

/** Reads the credentials the official CLI keeps for a folder of its own: `.credentials.json` in the folder
 *  (Linux), else the folder's Keychain item (macOS writes only there, so the file never appears and the
 *  login looked missing). The CLI renews them, never Topics. `readKeychain` is injectable for tests. */
export function readDirLogin(dir: string, readKeychain: (dir: string) => string | null = keychainDirBlob): DirLogin | null {
  let text: string | null = null;
  try {
    text = readSecretFile(join(dir, ".credentials.json"));
  } catch {
    text = readKeychain(dir);
  }
  return parseDirLogin(dir, text);
}

function parseDirLogin(dir: string, text: string | null): DirLogin | null {
  if (!text) return null;
  try {
    const j = JSON.parse(text).claudeAiOauth;
    if (!j?.accessToken) return null;
    return { dir, accessToken: j.accessToken, scopes: j.scopes ?? [], expiresAt: typeof j.expiresAt === "number" ? j.expiresAt : null };
  } catch {
    return null;
  }
}

/** `readDirLogin` for the heartbeat: the Keychain read is asynchronous and bounded. */
export async function readDirLoginAsync(dir: string, readKeychain: (dir: string) => Promise<string | null> = keychainDirBlobAsync): Promise<DirLogin | null> {
  let text: string | null = null;
  try {
    text = readSecretFile(join(dir, ".credentials.json"));
  } catch {
    text = await readKeychain(dir);
  }
  return parseDirLogin(dir, text);
}

export const dirLoginCanOpenSessions = (l: DirLogin | null): l is DirLogin => !!l && hasSessionScopes(l.scopes);

/** The first folder whose login can open sessions (sync, no renewal: for a yes/no at boot). */
export function pickDirLogin(dirs: string[]): DirLogin | null {
  for (const d of dirs) {
    const l = readDirLogin(d);
    if (dirLoginCanOpenSessions(l)) return l;
  }
  return null;
}

/** `pickDirLogin` for the heartbeat: same answer, no synchronous command. */
export async function pickDirLoginAsync(dirs: string[]): Promise<DirLogin | null> {
  for (const d of dirs) {
    const l = await readDirLoginAsync(d);
    if (dirLoginCanOpenSessions(l)) return l;
  }
  return null;
}

/** A token this close to its end is renewed before use. */
export const RENEW_MARGIN_MS = 10 * 60_000;

/** Runs the official CLI in the folder: it renews its own pair of tokens, Topics and its proxy never do. */
async function runClaudeStatus(dir: string): Promise<void> {
  await runBounded(["claude", "auth", "status"], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, stdout: "ignore", stderr: "ignore", timeoutMs: 30_000 });
}

/** Reads a folder's login, asking the CLI to renew it first when `expiresAt` is past or near. */
export async function renewedDirLogin(
  dir: string,
  opts: { renew?: (dir: string) => Promise<void>; now?: number } = {},
): Promise<DirLogin | null> {
  const now = opts.now ?? Date.now();
  const l = readDirLogin(dir);
  if (!l) return null;
  if (l.expiresAt === null || l.expiresAt - now > RENEW_MARGIN_MS) return l;
  // The CLI could not save the renewed pair in a locked Keychain either, and would open its dialog.
  if (keychainLockedOut()) return l.expiresAt > now ? l : null;
  try { await (opts.renew ?? runClaudeStatus)(dir); } catch { /* unreadable after: the re-read below says it */ }
  return readDirLogin(dir);
}

export interface DirChoice { login: DirLogin; quotaLeft: number | null }

/** Fraction of quota left in a folder's account (0..1) and the end of its weekly wall; null = unreadable. */
export interface DirQuota { quotaLeft: number; weeklyWallUntilMs: number | null }

const USAGE_TTL_MS = 60_000;
const usageCache = new Map<string, { at: number; q: DirQuota | null }>();

async function dirQuota(token: string, dir: string, now: number, fetchQuota: (token: string) => Promise<DirQuota | null>): Promise<DirQuota | null> {
  const hit = usageCache.get(dir);
  if (hit && now - hit.at < USAGE_TTL_MS) return hit.q;
  const q = await fetchQuota(token).catch(() => null);
  usageCache.set(dir, { at: now, q });
  return q;
}

/** Real usage read: the same endpoint the plan pacer uses, without touching the global hold. */
async function fetchDirQuota(token: string): Promise<DirQuota | null> {
  const { fetchUsage, EXHAUSTED_AT } = await import("../native/usage-window");
  const u = await fetchUsage(token, fetch, async () => null);
  if (!u) return null;
  const used = Math.max(u.fiveHour?.utilization ?? 0, u.sevenDay?.utilization ?? 0);
  const wall = u.sevenDay && u.sevenDay.utilization >= EXHAUSTED_AT ? (u.sevenDay.resetsAtMs ?? Date.now() + 3_600_000) : null;
  return { quotaLeft: Math.max(0, 1 - used / 100), weeklyWallUntilMs: wall };
}

let lastQuotaLeft: number | null = null;
/** Quota left of the account the node would use right now (the tray reads it); null until read. */
export const cloudQuotaLeft = (): number | null => lastQuotaLeft;

/**
 * Among all the folders: renew the near-expiry ones, drop those that cannot open sessions or sit at the
 * weekly wall, take the one with the most quota left (unreadable quota ranks after any read one).
 */
export async function chooseDirLogin(
  dirs: string[],
  opts: { renew?: (dir: string) => Promise<void>; fetchQuota?: (token: string) => Promise<DirQuota | null>; now?: number } = {},
): Promise<DirChoice | null> {
  const now = opts.now ?? Date.now();
  const fetchQuota = opts.fetchQuota ?? fetchDirQuota;
  const found: DirChoice[] = [];
  for (const d of dirs) {
    const l = await renewedDirLogin(d, { renew: opts.renew, now });
    if (!dirLoginCanOpenSessions(l)) continue;
    const q = await dirQuota(l.accessToken, d, now, fetchQuota);
    if (q?.weeklyWallUntilMs && q.weeklyWallUntilMs > now) continue;
    found.push({ login: l, quotaLeft: q?.quotaLeft ?? null });
  }
  found.sort((a, b) => (b.quotaLeft ?? -1) - (a.quotaLeft ?? -1));
  lastQuotaLeft = found[0]?.quotaLeft ?? null;
  return found[0] ?? null;
}

/** Test seam: forget the usage answers. @knipignore */
export function resetDirQuotaCache(): void { usageCache.clear(); lastQuotaLeft = null; }

const orgCache = new Map<string, string>();

async function orgFor(account: string | undefined, token: string): Promise<string> {
  // The Keychain login is read fresh every call, and so is its org: cached, a login
  // switched to another account sent the new token with the old org (30/10/2026).
  if (!account) return JSON.parse(readFileSync(join(homedir(), ".claude.json"), "utf8")).oauthAccount.organizationUuid;
  const hit = orgCache.get(account);
  if (hit) return hit;
  // ~/.claude.json only describes the logged-in account: for the others the org comes from the profile.
  const res = await fetch("https://api.anthropic.com/api/oauth/profile", {
    headers: { Authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`profilo ${account}: ${res.status}`);
  const org = ((await res.json()) as { organization: { uuid: string } }).organization.uuid;
  orgCache.set(account, org);
  return org;
}

export function credentialsFor(account?: string): (pin?: string) => Promise<CloudCredentials> {
  return async (pin?: string) => {
    // A fake API (e2e) never sees the real token.
    if (!cloudApiIsReal()) return { accessToken: "e2e-fake", orgUuid: "e2e-fake", accountId: "e2e-fake" };
    const dirs = cloudConfigDirs();
    if (dirs.length > 0) {
      // A session already launched stays with the folder that created it, whatever the quota ranking says now.
      if (pin) {
        const l = await renewedDirLogin(pin);
        if (!dirs.includes(pin) || !dirLoginCanOpenSessions(l)) throw new Error(`la cartella di login ${pin} della sessione non è più leggibile`);
        return { accessToken: l.accessToken, orgUuid: await orgFor(l.dir, l.accessToken), accountId: l.dir };
      }
      const chosen = await chooseDirLogin(dirs);
      if (!chosen) throw new Error("nessuna cartella di login dedicata può aprire sessioni cloud (senza scope, al muro settimanale o non rinnovabile)");
      const l = chosen.login;
      return { accessToken: l.accessToken, orgUuid: await orgFor(l.dir, l.accessToken), accountId: l.dir };
    }
    // A vdm account named by the rotation (`accounts.ts`), or the one a session was launched on.
    if (pin && pin !== "keychain") {
      const { accessToken } = accountOAuth(pin);
      return { accessToken, orgUuid: await orgFor(pin, accessToken), accountId: pin };
    }
    const chosen = resolveCloudAccount(account);
    const { accessToken } = chosen ? accountOAuth(chosen) : await keychainOAuth();
    return { accessToken, orgUuid: await orgFor(chosen, accessToken), accountId: chosen ?? "keychain" };
  };
}

/** The 5-hour and 7-day utilization of one vdm account (0..100), read with its own token; null = unreadable. */
export async function switcherAccountQuota(account: string): Promise<{ fiveHour: number | null; sevenDay: number | null; resetsAtMs: number | null; weekResetsAtMs: number | null } | null> {
  const { fetchUsage } = await import("../native/usage-window");
  const u = await fetchUsage(accountOAuth(account).accessToken, fetch, async () => null).catch(() => null);
  if (!u) return null;
  const resets = [u.fiveHour, u.sevenDay].filter((w) => w && w.utilization >= 95).map((w) => w!.resetsAtMs ?? 0);
  return { fiveHour: u.fiveHour?.utilization ?? null, sevenDay: u.sevenDay?.utilization ?? null, resetsAtMs: resets.length ? Math.max(...resets) : null, weekResetsAtMs: u.sevenDay?.resetsAtMs ?? null };
}
