/**
 * The person's own notice sound: one file each, always in the shape the client
 * converts it to (`shared/notice-routing.ts`), so what is stored is playable by
 * every window and its length is read from its size.
 */
import type { Database } from "bun:sqlite";
import { NOTICE_SAMPLE_RATE, OWN_SOUND_MAX_S, OWN_SOUND_NAME_MAX, WAV_HEADER_BYTES } from "../../shared/notice-routing";

const MAX_BYTES = WAV_HEADER_BYTES + OWN_SOUND_MAX_S * NOTICE_SAMPLE_RATE * 2;

/** 16-bit mono PCM at the one rate, header of 44 bytes, at most five seconds. */
export function isOwnSoundWav(b: Buffer): boolean {
  return b.length > WAV_HEADER_BYTES && b.length <= MAX_BYTES
    && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 16) === "WAVEfmt " && b.readUInt32LE(16) === 16
    && b.readUInt16LE(20) === 1 && b.readUInt16LE(22) === 1 && b.readUInt32LE(24) === NOTICE_SAMPLE_RATE && b.readUInt16LE(34) === 16
    && b.toString("latin1", 36, 40) === "data" && b.readUInt32LE(40) === b.length - WAV_HEADER_BYTES;
}

export function parseOwnSound(body: unknown): { name: string; wav: Buffer } | { error: string } {
  const { name, wav } = (body ?? {}) as { name?: unknown; wav?: unknown };
  const clean = typeof name === "string" ? name.trim() : "";
  if (!clean || clean.length > OWN_SOUND_NAME_MAX) return { error: `name must be 1 to ${OWN_SOUND_NAME_MAX} characters` };
  const bytes = typeof wav === "string" ? Buffer.from(wav, "base64") : null;
  if (!bytes || !isOwnSoundWav(bytes)) return { error: `wav must be a base64 16-bit mono WAV at ${NOTICE_SAMPLE_RATE} Hz, ${OWN_SOUND_MAX_S} seconds at most` };
  return { name: clean, wav: bytes };
}

/** Null when there is none, or the table cannot be read: the generated sounds stay. */
export function readOwnSoundName(db: Database, personId: string): string | null {
  try {
    return (db.query("SELECT name FROM notice_own_sounds WHERE person_id = ?").get(personId) as { name: string } | null)?.name ?? null;
  } catch (err) {
    console.warn("[notices] own sound unreadable:", (err as Error)?.message || err);
    return null;
  }
}

export function readOwnSoundWav(db: Database, personId: string): Uint8Array<ArrayBuffer> | null {
  return (db.query("SELECT wav FROM notice_own_sounds WHERE person_id = ?").get(personId) as { wav: Uint8Array<ArrayBuffer> } | null)?.wav ?? null;
}

export function writeOwnSound(db: Database, personId: string, sound: { name: string; wav: Buffer }): void {
  db.query("INSERT OR REPLACE INTO notice_own_sounds (person_id, name, wav, updated_at) VALUES (?,?,?,?)")
    .run(personId, sound.name, sound.wav, new Date().toISOString());
}
