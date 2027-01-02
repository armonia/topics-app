/**
 * «Correct» on a text file of a project (FILE-32): the same screen, delivered to
 * the chat of the project, and the file itself left as it was. Desktop and
 * WebKit: on a phone the file tree is reached another way, and the gestures are
 * covered by `suggest-corrections.spec.ts`.
 *
 * @covers FILE-32
 */
import { videoIfAllowed } from "./helpers/recording";
import { expect } from "@playwright/test";
import { writeFileSync } from "fs";
import { test } from "./fixtures/chat.fixture";
import { FileExplorerPage } from "./fixtures/file-explorer.fixture";
import { cleanupFileProject, seedFileProject } from "./helpers/file-project";
import { DRAFT, lastUserMessage, select } from "./helpers/suggest";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ video: videoIfAllowed("on") });

test.describe("correct a text file", () => {
  test("«Correct» on a file, and the file itself is not written", async ({ page, request }) => {
    const project = await seedFileProject(request, "suggest");
    writeFileSync(`${project.tmpDir}/volantino.md`, `${DRAFT}\n`);
    try {
      const files = new FileExplorerPage(page);
      await files.gotoProject(project.tmpDir, project.topicName);
      await files.getTreeItem("volantino.md").click();
      await page.getByTestId("suggest-open").click();
      await select(page, "bozza");
      await page.keyboard.type("versione");
      await expect(page.getByTestId("suggest-status")).toHaveText("Salvato");
      await page.getByTestId("suggest-send").click();
      const sessionKey = `topic:${project.topicId.slice(0, 8)}`;
      await expect.poll(() => lastUserMessage(page, sessionKey), { timeout: 20_000 }).toContain("File: volantino.md\n\n1. Riga 2, in «vi mando la bozza del volantino.»\n   Prima: «bozza»\n   Dopo: «versione»");
      const onDisk = await (await request.get(`${E2E_BASE}/api/files/content?path=${encodeURIComponent(`${project.tmpDir}/volantino.md`)}`)).text();
      expect(onDisk).toContain("vi mando la bozza del volantino.");
    } finally {
      await cleanupFileProject(request, project);
    }
  });
});
