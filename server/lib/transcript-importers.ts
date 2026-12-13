/**
 * The transcript importers, one per provider, as a LIST like the census in
 * `external-sessions-registry.ts`: supporting a new CLI is one line here.
 * Every importer turns the provider's transcript text into rows for the
 * `messages` table, so a chat can be measured from the DB whoever ran it.
 */
import type { StoredMessage } from "../types";
import { parseTranscriptToMessages } from "./claude-transcript-import";
import { parseCodexRollout } from "./codex-transcript-import";
import { parseJcodeJournal } from "./jcode-transcript-import";

export interface TranscriptImporter {
  /** Same name as the provider in the census. */
  provider: string;
  parse: (text: string) => StoredMessage[];
}

export const TRANSCRIPT_IMPORTERS: TranscriptImporter[] = [
  { provider: "claude-code", parse: parseTranscriptToMessages },
  { provider: "jcode", parse: (t) => parseJcodeJournal(t) },
  { provider: "codex", parse: (t) => parseCodexRollout(t) },
];

export function importerFor(provider: string): TranscriptImporter | undefined {
  return TRANSCRIPT_IMPORTERS.find((i) => i.provider === provider);
}
