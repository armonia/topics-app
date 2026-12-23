#!/usr/bin/env bun
/**
 * One-off: copy the free-channel keys from the macOS Keychain (and jcode's env
 * file for NIM) into the server credentials, without printing them.
 *
 *   bun run free-router:import-keys [--secrets-dir <dir>] [--cloudflare-account <id>]
 *
 * `--secrets-dir` defaults to the server's own (`resolveSecretsDir`, which
 * honours TOPICS_SECRETS_DIR); point it at the running server's folder when
 * running from another checkout. The Cloudflare account id may also come from
 * CLOUDFLARE_ACCOUNT_ID. The output lists names only.
 */
import { importFreeKeysFromKeychain } from "../server/providers/free-router/keychain-import";

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (process.platform !== "darwin") {
  console.error("free-router:import-keys reads the macOS Keychain: run it on the Mac that holds the keys.");
  process.exit(1);
}

const result = importFreeKeysFromKeychain({
  secretsDir: flag("--secrets-dir"),
  cloudflareAccount: flag("--cloudflare-account") ?? process.env.CLOUDFLARE_ACCOUNT_ID,
});
console.log(`imported: ${result.imported.join(", ") || "none"}`);
console.log(`not found: ${result.missing.join(", ") || "none"}`);
process.exit(result.imported.length > 0 ? 0 : 1);
