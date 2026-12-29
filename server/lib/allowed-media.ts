/**
 * SECURITY: attachment paths are stored AND later handed to an agent as "read
 * these files", so they pass the same allowlist that gates serving them
 * (/api/media: uploads, context, workspace/media dirs). Without this a comment
 * could reference ~/.ssh/id_rsa. Anything outside is silently dropped; the
 * comment itself still lands.
 */
import { isAbsolute } from "node:path";

export function allowedMedia(raw: unknown, isPathAllowed?: (path: string) => boolean): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((m): m is string => {
    // isAbsolute, not a leading "/": a Windows path (E:\...) is absolute too.
    if (typeof m !== "string" || !isAbsolute(m)) return false;
    if (typeof isPathAllowed !== "function") return true; // test ctx without the helper
    try { return isPathAllowed(m); } catch { return false; }
  });
}
