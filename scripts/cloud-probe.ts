#!/usr/bin/env bun
/**
 * Diagnosis of the Claude cloud accounts: for each dedicated login folder
 * (TOPICS_CLAUDE_CLOUD_CONFIG_DIRS, or the folders given as arguments) says whether it
 * can open sessions and which cloud environment is active. Read-only: opens nothing.
 * Exit 0 only when every account can; 1 otherwise (or when there is no account).
 */
import { CloudApi } from "../server/providers/claude-cloud/api";
import { cloudConfigDirs, renewedDirLogin, dirLoginCanOpenSessions, SESSION_SCOPES } from "../server/providers/claude-cloud/creds";

export interface ProbeLine { dir: string; ok: boolean; detail: string }

/** Repositories the account's GitHub app reaches; informational, an unreadable list never fails the probe. */
async function reachableRepos(token: string, org: string): Promise<string> {
  try {
    const res = await fetch(`https://api.anthropic.com/api/oauth/organizations/${org}/code/repos`, {
      headers: { Authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return `list unavailable (${res.status})`;
    const j = (await res.json()) as { repos?: Array<{ name?: string; full_name?: string }> } | Array<{ name?: string; full_name?: string }>;
    const list = (Array.isArray(j) ? j : j.repos ?? []).map((r) => r.full_name ?? r.name).filter(Boolean);
    return list.length ? list.join(", ") : "none";
  } catch {
    return "list unreachable";
  }
}

/** A CloudApi bound to the account of a dedicated login folder; null when the profile is refused. */
export async function openCloudApi(dir: string, login: { accessToken: string }): Promise<{ api: CloudApi; token: string; org: string } | null> {
  const profile = await fetch("https://api.anthropic.com/api/oauth/profile", {
    headers: { Authorization: `Bearer ${login.accessToken}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20" },
    signal: AbortSignal.timeout(20_000),
  }).then((r) => (r.ok ? r.json() as Promise<{ organization: { uuid: string } }> : null)).catch(() => null);
  if (!profile) return null;
  const org = profile.organization.uuid;
  return { api: new CloudApi(async () => ({ accessToken: login.accessToken, orgUuid: org, accountId: dir })), token: login.accessToken, org };
}

export async function probeDir(dir: string): Promise<ProbeLine> {
  // The official CLI renews the pair in that folder when it is near its end; never the proxy.
  const login = await renewedDirLogin(dir);
  if (!login) return { dir, ok: false, detail: "no credentials: run `CLAUDE_CONFIG_DIR=<dir> claude auth login --claudeai`" };
  if (!dirLoginCanOpenSessions(login)) return { dir, ok: false, detail: `login without scopes ${SESSION_SCOPES.join("+")} (setup-token?)` };
  if (login.expiresAt !== null && login.expiresAt < Date.now()) return { dir, ok: false, detail: "token expired: any `claude` call in that folder renews it" };
  const api = await openCloudApi(dir, login);
  if (!api) return { dir, ok: false, detail: "profile refused or unreachable" };
  try {
    const env = await api.api.defaultEnvironmentId();
    return { dir, ok: true, detail: `active environment ${env.id}; repos: ${await reachableRepos(api.token, api.org)}` };
  } catch (err) {
    return { dir, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

if (import.meta.main) {
  const dirs = process.argv.length > 2 ? process.argv.slice(2) : cloudConfigDirs();
  if (dirs.length === 0) {
    console.error("no dedicated login folder: set TOPICS_CLAUDE_CLOUD_CONFIG_DIRS or pass folders");
    process.exit(1);
  }
  const lines = await Promise.all(dirs.map(probeDir));
  for (const l of lines) console.log(`${l.ok ? "OK  " : "FAIL"} ${l.dir}: ${l.detail}`);
  process.exit(lines.every((l) => l.ok) ? 0 : 1);
}
