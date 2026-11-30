/**
 * A card preview starts from an empty database, even when the previous preview
 * on the same port left one behind. A database with a migration this branch
 * does not have made the next server fail on boot with «duplicate column name».
 *
 * @covers PREVIEW-DATA-01
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshPreviewDataDir } from "./preview-data";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "preview-data-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("freshPreviewDataDir", () => {
  test("drops the database a previous preview left, so the new server boots on an empty one", () => {
    const stale = join(root, "data");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "topics.db"), "database of another branch");

    const dataDir = freshPreviewDataDir(root);

    expect(dataDir).toBe(stale);
    expect(existsSync(join(dataDir, "topics.db"))).toBe(false);
  });

  test("leaves the client bundle in place: only the data is reset", () => {
    const bundle = join(root, "public");
    mkdirSync(bundle, { recursive: true });
    writeFileSync(join(bundle, "index.html"), "<html></html>");

    freshPreviewDataDir(root);

    expect(existsSync(join(bundle, "index.html"))).toBe(true);
  });

  test("works on the first start, when there is no data folder yet", () => {
    expect(() => freshPreviewDataDir(root)).not.toThrow();
    expect(existsSync(join(root, "data"))).toBe(false);
  });
});
