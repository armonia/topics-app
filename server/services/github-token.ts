/**
 * THE SERVER HOLDS THE GITHUB TOKEN, SO `gh` STOPS OPENING THE KEYCHAIN.
 *
 * Every `gh` command reads its token back from the Keychain (105 `security`
 * processes a minute, 20/12/2026). The server reads it once with `gh auth token`
 * and hands it to its `gh` and git-network children as `GH_TOKEN`: in the
 * environment only, never in argv, on disk or in a log. It is read again after
 * an hour, or after GitHub refused it.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runBounded } from "../../scripts/lib/git/bounded-spawn";
import { defaultKeychainUnlocked } from "../../scripts/lib/auth/keychain-unlocked";
import { isGithubCall } from "../../scripts/lib/git/github-gate";

export const GITHUB_TOKEN_TTL_MS = 60 * 60_000;
/** A read that gave nothing, or gave back the refused token, is not repeated before this. */
export const GITHUB_TOKEN_RETRY_MS = 60_000;

export type TokenLookup = { token: string } | { locked: true } | null;

export interface TokenDeps {
  /** `gh auth token`: the token, or `null` when `gh` has none to give. */
  read?: () => Promise<string | null>;
  now?: () => number;
  unlocked?: () => boolean | null;
  /** Whether `gh` keeps its token in the Keychain (no `oauth_token` in hosts.yml). */
  inKeychain?: () => boolean;
}

async function ghAuthToken(): Promise<string | null> {
  const r = await runBounded(["gh", "auth", "token"], { stdout: "pipe", stderr: "ignore", timeoutMs: 10_000 });
  const token = r.stdout.trim();
  return r.exitCode === 0 && /^\S{20,}$/.test(token) ? token : null;
}

export function ghKeepsTokenInKeychain(env: NodeJS.ProcessEnv = process.env): boolean {
  if (process.platform !== "darwin") return false;
  const dir = env.GH_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "gh");
  try { return !/^\s*oauth_token:/m.test(readFileSync(join(dir, "hosts.yml"), "utf8")); } catch { return true; }
}

export function createGithubToken(deps: TokenDeps = {}) {
  const read = deps.read ?? ghAuthToken;
  const now = deps.now ?? Date.now;
  const unlocked = deps.unlocked ?? defaultKeychainUnlocked;
  const inKeychain = deps.inKeychain ?? ghKeepsTokenInKeychain;
  let held: { token: string | null; at: number } | null = null;
  let stale = false;
  let refused: string | null = null;
  let reading: Promise<TokenLookup> | null = null;

  const answer = (token: string | null): TokenLookup => (token ? { token } : null);

  return {
    get(): Promise<TokenLookup> {
      if (held && !stale && now() - held.at < (held.token ? GITHUB_TOKEN_TTL_MS : GITHUB_TOKEN_RETRY_MS)) {
        return Promise.resolve(answer(held.token));
      }
      if (reading) return reading;
      // A locked Keychain is seen without any child, which would open the password dialog.
      if (inKeychain() && unlocked() === false) return Promise.resolve({ locked: true });
      reading = read()
        .catch(() => null)
        .then((token) => {
          held = { token, at: now() };
          stale = false;
          return answer(token);
        })
        .finally(() => { reading = null; });
      return reading;
    },
    /** GitHub refused `token`: the next `get` reads it again. */
    rejected(token: string): void {
      if (held?.token !== token) return;
      // Already read again after this very refusal: a revoked token must not mean one read per call.
      if (refused === token && now() - held.at < GITHUB_TOKEN_RETRY_MS) return;
      refused = token;
      stale = true;
    },
  };
}

export type GithubToken = ReturnType<typeof createGithubToken>;

let shared: GithubToken | null = null;

/** Off under `bun test`, whose fake `gh` scripts count their calls; `TOPICS_GITHUB_TOKEN_CACHE` 1 or 0 decides. */
export function serverGithubToken(): GithubToken | null {
  const flag = process.env.TOPICS_GITHUB_TOKEN_CACHE;
  if (flag === "0" || (flag !== "1" && process.env.NODE_ENV === "test")) return null;
  return (shared ??= createGithubToken());
}

/** `gh` (but not `gh auth`, which manages the token itself) and git's remote subcommands. */
function takesToken(argv: readonly string[]): boolean {
  return isGithubCall(argv) && !(/(^|[\\/])gh(\.exe)?$/.test(argv[0] ?? "") && argv[1] === "auth");
}

export function isTokenRefusal(err: string): boolean {
  // The remote may name a user before the host, `https://<user>@host`.
  return /HTTP 401|Bad credentials|Authentication failed for 'https:\/\/(?:[^/'@\s]*@)?github\.com/.test(err);
}

/** Exit code of a `gh` call not made because the Keychain is locked (EX_TEMPFAIL). */
export const GITHUB_LOCKED_CODE = 75;

/**
 * Runs a call with the held token in its environment. A refusal reads the token
 * again and, when it changed, repeats the call once: a 401 did nothing.
 */
export async function withGithubToken<T extends { code: number; err: string }>(
  argv: readonly string[],
  run: (env: Record<string, string>) => Promise<T>,
  locked: (why: string) => T,
  cache: GithubToken | null = serverGithubToken(),
): Promise<T> {
  // A token somebody already put in the environment wins.
  if (!cache || !takesToken(argv) || process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return run({});
  const first = await cache.get();
  if (first && "locked" in first) {
    // git may not need `gh` at all (SSH); `gh` would only open the password dialog.
    return /(^|[\\/])git(\.exe)?$/.test(argv[0] ?? "") ? run({}) : locked("keychain locked: gh not started");
  }
  const result = await run(first ? { GH_TOKEN: first.token } : {});
  if (!first || result.code === 0 || !isTokenRefusal(result.err)) return result;
  cache.rejected(first.token);
  const next = await cache.get();
  return next && "token" in next && next.token !== first.token ? run({ GH_TOKEN: next.token }) : result;
}
