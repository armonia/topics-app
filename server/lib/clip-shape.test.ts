/**
 * The size of a clip, and whether it has a picture at all, read from its header.
 *
 * @covers MEDIA-06
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clipSize } from "./clip-shape";

const FIXTURES = join(import.meta.dir, "../../tests/e2e/fixtures/video");
let root = "";
const write = (name: string, bytes: Buffer): string => {
  const file = join(root, name);
  writeFileSync(file, bytes);
  return file;
};

beforeAll(() => { root = mkdtempSync(join(tmpdir(), "clip-shape-")); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the size of a clip", () => {
  test("webm and mp4, the index of the mp4 after its frames included", () => {
    expect(clipSize(join(FIXTURES, "clip.webm"))).toEqual([96, 64]);
    expect(clipSize(join(FIXTURES, "clip-vp9.mp4"))).toEqual([320, 180]);
    const bytes = readFileSync(join(FIXTURES, "clip-h264.mp4"));
    expect(bytes.indexOf("moov")).toBeGreaterThan(bytes.indexOf("mdat"));
    expect(clipSize(join(FIXTURES, "clip-h264.mp4"))).toEqual([320, 180]);
  });

  test("a phone filmed upright: stored lying down, laid out turned", () => {
    const bytes = readFileSync(join(FIXTURES, "clip-h264.mp4"));
    const matrix = bytes.indexOf("tkhd") - 4 + 48;
    for (const [i, v] of [0, 0x00010000, 0, 0xffff0000, 0].entries()) bytes.writeUInt32BE(v, matrix + i * 4);
    expect(clipSize(write("upright.mov", bytes))).toEqual([180, 320]);
  });

  test("a recording with sound and no picture says so, by its content", () => {
    expect(clipSize(join(FIXTURES, "voice.webm"))).toEqual([0, 0]);
  });

  test("a file that cannot be read as a clip has no answer", () => {
    expect(clipSize(write("text.webm", Buffer.from("not a clip")))).toBeNull();
    expect(clipSize(write("text.mp4", Buffer.from("not a clip either, but long enough to have a box")))).toBeNull();
    expect(clipSize(write("cut.webm", readFileSync(join(FIXTURES, "clip.webm")).subarray(0, 120)))).toBeNull();
    expect(clipSize(write("cut.mp4", readFileSync(join(FIXTURES, "clip-h264.mp4")).subarray(0, 2000)))).toBeNull();
    expect(clipSize(write("empty.mp4", Buffer.alloc(0)))).toBeNull();
    // A box that says it is zero bytes long must not hold the walk forever.
    expect(clipSize(write("zeros.mp4", Buffer.alloc(4096)))).toBeNull();
    expect(clipSize(join(root, "missing.mp4"))).toBeNull();
  });
});
