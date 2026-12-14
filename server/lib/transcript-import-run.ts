/**
 * Runs a transcript importer over a provider's file and says where the rows go.
 * The file must sit under that provider's own session store: the path comes
 * from a request, so it is never read blindly.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import type { StoredMessage } from "../types";
import { importerFor } from "./transcript-importers";

/** Where each CLI keeps its transcripts, relative to the home folder. */
const STORE_DIRS: Record<string, string[]> = {
  "claude-code": [".claude", "projects"],
  jcode: [".jcode", "sessions"],
  codex: [".codex", "sessions"],
};

export interface TranscriptImportResult {
  sessionKey: string;
  messages: StoredMessage[];
}

export type TranscriptImportOutcome = TranscriptImportResult | { error: string; status: number };

/** The session key a transcript file is stored under by default. */
export function defaultSessionKey(provider: string, file: string): string {
  const name = basename(file).replace(/\.journal\.jsonl$|\.jsonl$|\.json$/, "");
  return `external:${provider}:${name}`;
}

export function readTranscript(
  provider: string,
  file: string,
  sessionKey?: string,
  home: string = homedir(),
): TranscriptImportOutcome {
  const importer = importerFor(provider);
  const store = STORE_DIRS[provider];
  if (!importer || !store) return { error: `unknown provider: ${provider}`, status: 400 };
  if (!file || !existsSync(file)) return { error: "transcript not found", status: 404 };
  const real = realpathSync(resolve(file));
  const root = join(realpathSync(home), ...store) + sep;
  if (!real.startsWith(root)) return { error: "transcript is outside the provider's session store", status: 400 };
  const messages = importer.parse(readFileSync(real, "utf-8"));
  return { sessionKey: sessionKey || defaultSessionKey(provider, real), messages };
}
