/** The write half of the CLI's Keychain item, for `auth.ts`. */
import { quoteForSecurityStdin, SECURITY_MAX_LINE } from "../../lib/security-stdin";
import type { KeychainRunner, KeychainRunResult } from "./auth";

/**
 * Only "no such item" starts from nothing. Any other unreadable answer leaves the
 * item alone: rewriting it would drop every key of the CLI's we did not read.
 * The messages never quote the item, which holds the tokens.
 */
export function itemToRewrite(r: KeychainRunResult): Record<string, unknown> {
  if (r.status === 44) return {};
  if (r.status !== 0) throw new Error(`keychain write failed: the item could not be read (exit ${r.status})`);
  let doc: unknown = null;
  try { doc = JSON.parse(r.stdout.trim()); } catch { /* reported below, without the content */ }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("keychain write failed: the item is not a JSON object");
  return doc as Record<string, unknown>;
}

/**
 * The document goes to `security -i` on stdin, so `ps` never shows the tokens.
 * That mode cuts a long line, and non-ASCII reads back as hex: such a document
 * (a large `mcpOAuth`) still travels in argv rather than be lost.
 */
export function addKeychainItem(
  run: KeychainRunner, service: string, account: string, doc: string, stored: () => boolean,
): KeychainRunResult {
  const line = [
    "add-generic-password", "-U",
    "-s", quoteForSecurityStdin(service),
    "-a", quoteForSecurityStdin(account),
    "-w", quoteForSecurityStdin(doc),
  ].join(" ") + "\n";
  if (line.length > SECURITY_MAX_LINE || !/^[\x20-\x7e]*\n$/.test(line)) {
    return run("security", ["add-generic-password", "-U", "-s", service, "-a", account, "-w", doc]);
  }
  const r = run("security", ["-i"], line);
  if (r.status !== 0) return r;
  // Read back: the pair is only safe once the item really holds it.
  return stored() ? r : { status: 1, stdout: "", stderr: "the item did not read back as written" };
}
