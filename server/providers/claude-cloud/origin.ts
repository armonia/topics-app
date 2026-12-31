/** What an origin URL names on GitHub, and the companion repositories a card cites. */
import type { CloudSource } from "./api";
import { runBounded } from "../../../scripts/lib/git/bounded-spawn";

/**
 * Repositories a card works on besides its own: the cloud VM clones only what the launch lists,
 * so a card that cites one of them gets it as an extra source. The list is configuration
 * (`TOPICS_CLOUD_COMPANION_REPOS`, comma separated «owner/repo»), never names in the code; a repo
 * is cited by its slug or by its checkout path under `~/.claude/<name>`.
 */
export function companionSources(text: string, ownRepo: string | null, configured = process.env.TOPICS_CLOUD_COMPANION_REPOS ?? ""): CloudSource[] {
  const escape = (x: string) => x.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return configured.split(",").map((r) => r.trim()).filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r))
    .filter((repo) => {
      if (repo.toLowerCase() === ownRepo?.toLowerCase()) return false;
      const name = repo.split("/")[1];
      return new RegExp(`(?:${escape(repo)}|\\.claude\\/${escape(name)})(?![\\w.-])`, "i").test(text);
    })
    .map((repo) => ({ repo, revision: "main" }));
}

/**
 * «git@github.com:o/r.git», «https://github.com/o/r», «ssh://git@ssh.github.com:443/o/r.git»,
 * ssh alias «git@github.com-work:o/r» → «o/r». Any other host → null: the host is
 * compared whole, never as a substring (notgithub.com, github.com.evil.example, a local
 * path with «github.com» inside are other repos).
 */
const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);

/**
 * An ssh alias («github.com-work») is GitHub only if ~/.ssh/config takes it there: that is told by
 * `ssh -G`, which resolves without connecting. The name alone proves nothing
 * (`github.com-evil.com` is a real domain).
 */
async function sshAliasIsGithub(alias: string): Promise<boolean> {
  if (!/^[\w.-]+$/.test(alias)) return false;
  const r = await runBounded(["ssh", "-G", "--", alias], { stdout: "pipe", stderr: "ignore", timeoutMs: 5_000 });
  if (r.exitCode !== 0) return false;
  const host = r.stdout.match(/^hostname (\S+)$/m)?.[1]?.toLowerCase();
  return !!host && GITHUB_HOSTS.has(host);
}

interface ParsedOrigin { host: string; slug: string; viaSsh: boolean }

function parseOrigin(originUrl: string): ParsedOrigin | null {
  const raw = originUrl.trim();
  let host: string;
  let path: string;
  let viaSsh: boolean;
  const scp = raw.match(/^(?:[\w.-]+@)?([^:/@\s]+):(?!\/\/)(.+)$/);
  if (scp) {
    [host, path, viaSsh] = [scp[1]!, scp[2]!, true];
  } else {
    let u: URL;
    try { u = new URL(raw); } catch { return null; }
    if (!["https:", "http:", "ssh:", "git+ssh:", "git:"].includes(u.protocol)) return null;
    [host, path, viaSsh] = [u.hostname, u.pathname, u.protocol === "ssh:" || u.protocol === "git+ssh:"];
  }
  const m = path.replace(/^\/+/, "").match(/^([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  return m ? { host: host.toLowerCase(), slug: `${m[1]}/${m[2]}`, viaSsh } : null;
}

/** Like `githubSlug`, plus the ssh aliases that `ssh -G` resolves to GitHub. */
export async function resolveGithubSlug(originUrl: string): Promise<string | null> {
  const o = parseOrigin(originUrl);
  if (!o) return null;
  if (GITHUB_HOSTS.has(o.host)) return o.slug;
  return o.viaSsh && (await sshAliasIsGithub(o.host)) ? o.slug : null;
}
