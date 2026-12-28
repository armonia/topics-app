/**
 * The answers a hover card gets from `GET /api/files/content?preview=1`, asked
 * of both servers: the Bun route and the Rust files library.
 *
 * The protected folder here is a photo library: it is one wherever it sits, so
 * the cases need no home folder of their own.
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PREVIEW_CASES = [
  { name: "a text file is read", file: "note.txt", preview: true, status: 200, body: "hello\n" },
  { name: "a picture only has to exist", file: "shot.PNG", preview: true, status: 204, body: "" },
  { name: "a file that is gone", file: "gone.txt", preview: true, status: 404, body: null },
  { name: "a picture that is gone", file: "gone.png", preview: true, status: 404, body: null },
  { name: "a file in a photo library is not read", file: "Trip.photoslibrary/data.txt", preview: true, status: 403, body: "Protected folder" },
  { name: "a picture in a photo library is not offered", file: "Trip.photoslibrary/shot.png", preview: true, status: 403, body: "Protected folder" },
  { name: "a link into a photo library is not read", file: "shortcut/data.txt", preview: true, status: 403, body: "Protected folder" },
  { name: "opening the file on purpose still reads it", file: "Trip.photoslibrary/data.txt", preview: false, status: 200, body: "private\n" },
] as const;

export function writePreviewFixture(project: string): void {
  const library = join(project, "Trip.photoslibrary");
  mkdirSync(library, { recursive: true });
  writeFileSync(join(project, "note.txt"), "hello\n");
  writeFileSync(join(project, "shot.PNG"), "not really a picture");
  writeFileSync(join(library, "data.txt"), "private\n");
  writeFileSync(join(library, "shot.png"), "not really a picture");
  symlinkSync(library, join(project, "shortcut"), "junction");
}

export const previewUrl = (project: string, file: string, preview: boolean): string =>
  `/api/files/content?path=${encodeURIComponent(join(project, file))}${preview ? "&preview=1" : ""}`;
