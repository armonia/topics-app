/**
 * Prints a provider transcript as `messages` rows (JSON), without a server or a DB write.
 * Used by the retrospective measurement for sessions the DB does not hold yet.
 * Run: bun run scripts/transcript-dump.ts <provider> <file>
 */
import { readTranscript } from "../server/lib/transcript-import-run";

const [provider, file] = process.argv.slice(2);
const out = readTranscript(provider ?? "", file ?? "");
if ("error" in out) {
  console.error(out.error);
  process.exit(1);
}
console.log(JSON.stringify({ sessionKey: out.sessionKey, messages: out.messages }));
