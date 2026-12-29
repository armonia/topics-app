/**
 * Does the CLI session on disk actually hold the chat it is resumed for?
 *
 * A fresh session gets the chat's history as a recap inside its first message
 * (CCLI-06). Interrupted after it took that message and before it recorded it
 * (measured on 2.1.358: a `UserPromptSubmit` hook that did not return), the CLI
 * leaves a transcript with only "[Request interrupted by user]". `--resume`
 * then succeeds and the model knows nothing of the chat (chat 3d82e9af, 28/12).
 * So a resume asks the transcript, which also survives a server restart.
 */
import { closeSync, openSync, readSync } from "fs";
import { StringDecoder } from "string_decoder";

const CHUNK_BYTES = 64 * 1024;

/** A line that proves the history is there: a real answer, or the recap itself. */
function holdsHistory(line: string): boolean {
  if (line.includes('"type":"user"') && line.includes("<conversation_recap>")) return true;
  if (!line.includes('"type":"assistant"')) return false;
  try {
    const entry = JSON.parse(line) as { type?: string; message?: { model?: string } };
    // `<synthetic>` is the CLI's own filler ("No response requested.", API errors).
    return entry.type === "assistant" && entry.message?.model !== "<synthetic>";
  } catch {
    return false;
  }
}

/**
 * True when the transcript at `file` exists and holds neither an answer of the
 * model nor a recap. An unreadable or absent file is not this case: a resume of
 * it fails, and the lost-session recovery starts over with the recap.
 */
export function transcriptLostHistory(file: string): boolean {
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return false; }
  try {
    const buffer = Buffer.alloc(CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) return !holdsHistory(pending);
      const lines = (pending + decoder.write(buffer.subarray(0, read))).split("\n");
      pending = lines.pop() ?? "";
      // An answered session says so within its first lines: stop there.
      if (lines.some(holdsHistory)) return false;
    }
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}
