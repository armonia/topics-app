/**
 * The preview answers of the Rust files library: the same cases as the Bun route.
 *
 *   cargo build --release --manifest-path native/server-files/Cargo.toml
 *   bun test ./native/server-files/preview.test.ts
 *
 * @covers CHAT-USAB-19
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PREVIEW_CASES, previewUrl, writePreviewFixture } from "../../tests/contract/file-preview-cases";
import { startDriver } from "./driver";

const root = realpathSync(mkdtempSync(join(tmpdir(), "files-preview-")));
let driver: ReturnType<typeof startDriver>;

beforeAll(() => {
  writePreviewFixture(root);
  driver = startDriver({ projects: [root], backups: join(root, ".backups"), uploads: root, appData: root, mediaDirs: [] });
});
afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

for (const c of PREVIEW_CASES) {
  test(c.name, async () => {
    const reply = (await driver.request("GET", previewUrl(root, c.file, c.preview)))!;
    expect(reply.status).toBe(c.status);
    if (c.body !== null) expect(reply.body.toString()).toBe(c.body);
  });
}
