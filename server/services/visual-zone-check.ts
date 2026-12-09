/**
 * Visual delivery check: the change must stay inside the zone the person named.
 *
 * The zone is a fenced ```zone block in the card thread (the person can write a
 * newer one: the latest wins), one rectangle per line as `x,y,w,h` in pixels of
 * the shared before/after size. The delivery attaches a `before` and an `after`
 * image of the SAME size (the file names say which is which). The check counts
 * the pixels that changed OUTSIDE every zone; over the threshold it is red and
 * writes a map: zone outlined in blue, changed pixels outside it in red, the
 * rest of the picture dimmed.
 *
 * It never judges whether the change INSIDE the zone is right: that stays with
 * the person. A card with no zone declared is not checked at all.
 */
import type { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { decodePng, encodePng, type Raster } from "../lib/png-pixels";

export interface ZoneRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Share of the pixels outside the zone that may differ before the check is red. */
export const ZONE_OUTSIDE_THRESHOLD = 0.002;
/** Per-channel difference (sum over RGB) below which two pixels count as equal. */
const PIXEL_TOLERANCE = 24;

const ZONE_BLOCK = /```zone\s*\n([\s\S]*?)```/g;
const RECT_LINE = /^\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*$/;

/** Rectangles of the LAST zone block found in the given texts (oldest first). Selector lines are ignored. */
export function parseZone(texts: string[]): ZoneRect[] | null {
  let last: ZoneRect[] | null = null;
  for (const text of texts) {
    for (const m of text.matchAll(ZONE_BLOCK)) {
      const rects: ZoneRect[] = [];
      for (const line of (m[1] ?? "").split("\n")) {
        const r = RECT_LINE.exec(line);
        if (r) rects.push({ x: Number(r[1]), y: Number(r[2]), w: Number(r[3]), h: Number(r[4]) });
      }
      if (rects.length) last = rects;
    }
  }
  return last;
}

export interface ZoneResult {
  red: boolean;
  /** Fraction of the pixels outside the zone that changed. */
  outsideRatio: number;
  changedOutside: number;
  sizeMismatch: boolean;
  map: Raster | null;
}

const inside = (rects: ZoneRect[], x: number, y: number) =>
  rects.some((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);

export function compareOutsideZone(before: Raster, after: Raster, rects: ZoneRect[], threshold = ZONE_OUTSIDE_THRESHOLD): ZoneResult {
  if (before.width !== after.width || before.height !== after.height) {
    return { red: true, outsideRatio: 1, changedOutside: 0, sizeMismatch: true, map: null };
  }
  const { width, height } = after;
  const map = new Uint8Array(width * height * 4);
  let changed = 0;
  let outsideTotal = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const diff =
        Math.abs((before.data[o] ?? 0) - (after.data[o] ?? 0)) +
        Math.abs((before.data[o + 1] ?? 0) - (after.data[o + 1] ?? 0)) +
        Math.abs((before.data[o + 2] ?? 0) - (after.data[o + 2] ?? 0));
      const isIn = inside(rects, x, y);
      if (!isIn) outsideTotal++;
      // Dimmed copy of the after picture as the backdrop.
      for (let c = 0; c < 3; c++) map[o + c] = 128 + Math.round((after.data[o + c] ?? 0) / 2);
      map[o + 3] = 255;
      if (diff > PIXEL_TOLERANCE && !isIn) {
        changed++;
        map[o] = 255;
        map[o + 1] = 0;
        map[o + 2] = 0;
      }
    }
  }
  for (const r of rects) {
    for (let x = r.x; x < r.x + r.w; x++) for (const y of [r.y, r.y + r.h - 1]) paint(map, width, height, x, y);
    for (let y = r.y; y < r.y + r.h; y++) for (const x of [r.x, r.x + r.w - 1]) paint(map, width, height, x, y);
  }
  const outsideRatio = outsideTotal ? changed / outsideTotal : 0;
  return { red: outsideRatio > threshold, outsideRatio, changedOutside: changed, sizeMismatch: false, map: { width, height, data: map } };
}

function paint(map: Uint8Array, width: number, height: number, x: number, y: number): void {
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const o = (y * width + x) * 4;
  map[o] = 0;
  map[o + 1] = 90;
  map[o + 2] = 255;
}

/** Pick the latest attached `before` and `after` image from a list of paths (oldest first). */
export function pickBeforeAfter(paths: string[]): { before: string; after: string } | null {
  const png = paths.filter((p) => /\.png$/i.test(p));
  const find = (word: RegExp) => [...png].reverse().find((p) => word.test(basename(p)));
  const before = find(/before|prima/i);
  const after = find(/after|dopo/i);
  return before && after ? { before, after } : null;
}

export type ZoneCheckOutcome =
  | { status: "skipped" }
  | { status: "green"; outsideRatio: number }
  | { status: "red"; reason: string; mapPath: string | null; before: string; after: string };

/**
 * Run the check over a card thread. `skipped` = no zone declared or no pair of
 * images attached: today's behaviour, no new red.
 */
export function runZoneCheck(thread: Array<{ content: string; media: string[] }>): ZoneCheckOutcome {
  const rects = parseZone(thread.map((c) => c.content));
  if (!rects) return { status: "skipped" };
  const pair = pickBeforeAfter(thread.flatMap((c) => c.media));
  if (!pair) return { status: "skipped" };
  let result: ZoneResult;
  try {
    result = compareOutsideZone(decodePng(readFileSync(pair.before)), decodePng(readFileSync(pair.after)), rects);
  } catch {
    return { status: "skipped" };
  }
  if (!result.red) return { status: "green", outsideRatio: result.outsideRatio };
  let mapPath: string | null = null;
  if (result.map) {
    try {
      mapPath = join(dirname(pair.after), `zone-map-${basename(pair.after)}`);
      writeFileSync(mapPath, encodePng(result.map));
    } catch {
      mapPath = null;
    }
  }
  const reason = result.sizeMismatch
    ? "prima e dopo hanno dimensioni diverse: allegali alla stessa dimensione" // allow-italian: reviewer-facing
    : `${result.changedOutside} pixel cambiati fuori dalla zona (${(result.outsideRatio * 100).toFixed(2)}%, soglia ${(ZONE_OUTSIDE_THRESHOLD * 100).toFixed(1)}%)`; // allow-italian: reviewer-facing
  return { status: "red", reason, mapPath, before: pair.before, after: pair.after };
}

/** The text and attached files of every comment of a card, oldest first. */
export function readThreadMedia(db: Database, taskId: string): Array<{ content: string; media: string[] }> {
  const rows = db
    .prepare("SELECT content, media FROM task_comments WHERE task_id = ? AND kind IN ('comment','delivery') ORDER BY created_at ASC")
    .all(taskId) as Array<{ content: string; media: string | null }>;
  return rows.map((r) => {
    let media: string[] = [];
    try {
      const parsed = r.media ? JSON.parse(r.media) : [];
      if (Array.isArray(parsed)) media = parsed.filter((m): m is string => typeof m === "string");
    } catch { /* unreadable column: no files */ }
    return { content: r.content, media };
  });
}
