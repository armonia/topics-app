/**
 * What a hover card is told about a file: read, gone, or in a protected folder.
 *
 * @covers CHAT-USAB-19
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PREVIEW_CASES, previewUrl, writePreviewFixture } from "../../tests/contract/file-preview-cases";
import { isInProtectedArea } from "../lib/protected-app-data";
import type { AppContext } from "../types";
import { createFilesRouter } from "./files";

const root = realpathSync(mkdtempSync(join(tmpdir(), "files-preview-")));
const router = createFilesRouter({
  json: (data: unknown, status = 200) => Response.json(data, { status }),
  errorResponse: (status: number, message: string) => Response.json({ error: message }, { status }),
  resolveProjectPath: (path: string) => path,
} as unknown as AppContext);

beforeAll(() => writePreviewFixture(root));
afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const c of PREVIEW_CASES) {
  test(c.name, async () => {
    const url = new URL(`http://fixture.invalid${previewUrl(root, c.file, c.preview)}`);
    const res = (await router(new Request(url), url, url.pathname, "GET"))!;
    expect(res.status).toBe(c.status);
    if (c.body !== null) expect(await res.text()).toBe(c.body);
  });
}

test("another app's folder under Library is protected, the rest of Library is not", () => {
  const home = join(root, "home");
  expect(isInProtectedArea(join(home, "Library", "Containers", "com.x", "a.txt"), home)).toBe(true);
  expect(isInProtectedArea(join(home, "Library", "Logs", "a.log"), home)).toBe(false);
  expect(isInProtectedArea(join(home, "projects", "a.txt"), home)).toBe(false);
});
