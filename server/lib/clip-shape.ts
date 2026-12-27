/**
 * The size of a clip, read from its header like `services/image-shape.ts` does
 * for a picture: no decoder, no dependency.
 *
 * The extension does not say what a `.webm` is: a screen recording and a voice
 * note recorded by a browser carry the same one. The list of tracks does, and
 * it sits next to the size, so one read answers both: `[0, 0]` is a file with
 * sound and no picture, `null` is "could not tell".
 */
import { closeSync, openSync, readSync } from "node:fs";
import type { MediaSize } from "../../shared/media-sizes";

const NO_PICTURE: MediaSize = [0, 0];

/** Enough for the tracks of a WebM, which come before its frames. */
const WEBM_HEAD = 64 * 1024;
/** Boxes looked at in one MP4 file: a real one has a dozen before the answer. */
const MAX_BOXES = 400;

type Read = (at: number, length: number) => Buffer;

export function clipSize(file: string): MediaSize | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const open = fd;
    const read: Read = (at, length) => {
      const bytes = Buffer.alloc(length);
      return bytes.subarray(0, readSync(open, bytes, 0, length, at));
    };
    const magic = read(0, 4);
    return magic.length === 4 && magic.readUInt32BE(0) === EBML ? webmSize(read(0, WEBM_HEAD)) : mp4Size(read);
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const VIDEO = 0xe0;
const PIXEL_WIDTH = 0xb0;
const PIXEL_HEIGHT = 0xba;

/** The elements of `b` between `from` and `to`: id, and where the content starts and ends. */
function* elements(b: Buffer, from: number, to: number): Generator<{ id: number; start: number; end: number }> {
  let at = from;
  while (at < to) {
    const idLength = Math.clz32(b[at]!) - 23;
    if (idLength > 4 || at + idLength >= to) return;
    const id = b.readUIntBE(at, idLength);
    at += idLength;
    const sizeLength = Math.clz32(b[at]!) - 23;
    if (sizeLength > 8 || at + sizeLength > to) return;
    let size = b[at]! & (0xff >> sizeLength);
    let unknown = size === 0xff >> sizeLength;
    for (let i = 1; i < sizeLength; i++) {
      size = size * 256 + b[at + i]!;
      unknown &&= b[at + i] === 0xff;
    }
    at += sizeLength;
    // A live recording does not know the size of its segment: it runs to the end.
    const end = unknown ? to : at + size;
    yield { id, start: at, end };
    at = end;
  }
}

function webmSize(b: Buffer): MediaSize | null {
  for (const segment of elements(b, 0, b.length)) {
    if (segment.id !== SEGMENT) continue;
    for (const tracks of elements(b, segment.start, Math.min(segment.end, b.length))) {
      if (tracks.id !== TRACKS) continue;
      if (tracks.end > b.length) return null;
      for (const track of elements(b, tracks.start, tracks.end)) {
        if (track.id !== TRACK_ENTRY) continue;
        for (const video of elements(b, track.start, track.end)) {
          if (video.id !== VIDEO) continue;
          const side: Record<number, number> = {};
          for (const e of elements(b, video.start, video.end)) {
            if (e.id === PIXEL_WIDTH || e.id === PIXEL_HEIGHT) side[e.id] = b.readUIntBE(e.start, e.end - e.start);
          }
          const width = side[PIXEL_WIDTH];
          const height = side[PIXEL_HEIGHT];
          return width && height ? [width, height] : null;
        }
      }
      return NO_PICTURE;
    }
  }
  return null;
}

/**
 * The boxes are walked by position and never loaded: a clip written in one pass
 * has its index after the frames, tens of megabytes in.
 */
function mp4Size(read: Read): MediaSize | null {
  let left = MAX_BOXES;
  function* boxes(from: number, to: number): Generator<{ type: string; start: number; end: number }> {
    let at = from;
    while (at < to && left-- > 0) {
      const head = read(at, 16);
      if (head.length < 8) return;
      const short = head.readUInt32BE(0);
      const wide = short === 1 && head.length === 16;
      const size = wide ? Number(head.readBigUInt64BE(8)) : short === 0 ? to - at : short;
      if (size < 8) return;
      yield { type: head.toString("latin1", 4, 8), start: at + (wide ? 16 : 8), end: at + size };
      at += size;
    }
  }
  for (const moov of boxes(0, Infinity)) {
    if (moov.type !== "moov") continue;
    let tracks = 0;
    for (const track of boxes(moov.start, moov.end)) {
      if (track.type !== "trak") continue;
      for (const box of boxes(track.start, track.end)) {
        if (box.type !== "tkhd") continue;
        tracks++;
        const head = read(box.start, 96);
        // Version 1 writes its times and duration in 64 bits.
        const matrix = head[0] === 1 ? 52 : 40;
        const width = head.readUInt32BE(matrix + 36) >>> 16;
        const height = head.readUInt32BE(matrix + 40) >>> 16;
        if (!width || !height) break;
        // Turned by a quarter: a phone films upright and stores it lying down.
        return head.readInt32BE(matrix) === 0 && head.readInt32BE(matrix + 16) === 0 ? [height, width] : [width, height];
      }
    }
    return tracks > 0 ? NO_PICTURE : null;
  }
  return null;
}
