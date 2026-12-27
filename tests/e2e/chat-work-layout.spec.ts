/**
 * THE WORK OF A CHAT: A PANEL ON THE RIGHT, OR ONE ROW (CHAT-WORK-01/02).
 *
 * The chat's own width decides. Opened by hand, the panel never shrinks the
 * reading column and never covers it; on a narrow chat the row opens a sheet.
 * With `WORK_SHOT_DIR` set the page is photographed.
 *
 * @covers CHAT-WORK-01, CHAT-WORK-02
 */
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";

hermetic(test);
const NAME = "Schede prodotto sul telefono " + Date.now();
let topicId = "";

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, NAME)).id;
  const sessionKey = `topic:${topicId.slice(0, 8)}`;
  const now = Date.now();
  let parentId: string | undefined;
  const lines: ["user" | "assistant", string][] = [
    ["user", "Le schede prodotto sul telefono sono lente e la foto grande arriva dopo il testo. Sistemiamole tutte prima di gennaio."],
    ["assistant", "Ho guardato le dodici schede più visitate. **La foto grande pesa 1,8 MB** e il telefono la scarica intera anche quando ne mostra un quarto.\n\nDivido il lavoro in quattro pezzi, così vanno avanti insieme."],
    ["user", "Quanto manca? Domani mattina vorrei vederle dal telefono."],
    ["assistant", "Due schede su tre sono pronte. Finisco stanotte e domani alle 9 trovi il link qui, con le foto prima e dopo di ognuna."],
  ];
  for (const [i, [role, content]] of lines.entries()) {
    parentId = (await seedMessage(request, { sessionKey, role, content, parentId, timestamp: new Date(now - 60_000 + i * 1_000).toISOString() })).id;
  }
  await request.put(`/api/topics/${topicId}/goal`, { data: { content: "Schede prodotto veloci e leggibili sul telefono" } });
  const goal = (await (await request.get(`/api/topics/${topicId}/goal`)).json()) as { goal: { id: string } };
  const step = (content: string, status: string) => ({ content, status });
  await request.put(`/api/goals/${goal.goal.id}/steps`, { data: { steps: [
    step("Misura delle dodici schede", "completed"), step("Foto leggere", "completed"), step("Prove sul telefono", "in_progress"),
    step("Modulo d'ordine", "pending"), step("Testi in inglese", "pending"), step("Link per la prova di domani", "pending"), step("Pulizia", "pending"),
  ] } });
});
test.afterAll(async ({ request }) => { if (topicId) await deleteTopic(request, topicId); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, [topicId]); });

for (const width of [1440, 390]) {
  test(`the work of the chat at ${width}`, async ({ page }) => {
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const agent = (id: string, name: string, preview: string, min: number, state = "working") => ({ kind: "agent", id, name, runtime: "cli", state, preview, startedAt: at(min) });
    await page.route(`**/api/topics/${topicId}/live-work`, (route) => route.fulfill({ json: { rows: [
      agent("w1", "Foto leggere per le schede", "Edit: client/src/product/Photo.tsx", 74),
      agent("w2", "Pagina dei prezzi", "Bash: bun test src/pricing/Pricing.test.tsx", 38),
      agent("w3", "Prove sul telefono", "Le prime otto schede passano", 27),
      agent("w4", "Testi delle schede in inglese", "", 12, "awaiting"),
    ] } }));
    await page.setViewportSize({ width, height: 860 });
    await page.goto(`/?topic=${topicId}`);
    const row = page.getByTestId("chat-work-row");
    if (!(await row.isVisible().catch(() => false))) {
      await page.getByRole("treeitem", { name: new RegExp(NAME) }).first().click({ timeout: 20_000 }).catch(() => {});
    }
    await expect(row.getByTestId("chat-work-agents")).toContainText("4", { timeout: 20_000 });
    const shoot = async (name: string) => {
      const dir = process.env.WORK_SHOT_DIR;
      if (dir) await page.screenshot({ path: join(dir, `${name}-${width}-${test.info().project.name}.png`) });
    };
    const words = page.getByText("Due schede su tre sono pronte").first();
    const closed = (await words.boundingBox())!;
    expect((await row.boundingBox())!.height).toBeLessThanOrEqual(44);
    await shoot("chiusa");
    await row.getByTestId("chat-work-toggle").click();
    const surface = page.getByTestId(width === 1440 ? "chat-work-panel" : "chat-work-sheet");
    await expect(surface.getByTestId("subagent-row")).toHaveCount(4);
    await expect(surface.getByTestId("chat-work-plan")).toContainText("Prove sul telefono");
    await shoot("aperta");
    const open = (await words.boundingBox())!;
    expect(open.width, "the text keeps its width").toBeCloseTo(closed.width, 0);
    expect(open.y, "and its height on the page").toBeCloseTo(closed.y, 0);
    if (width === 1440) expect(open.x + open.width, "the panel is beside the text").toBeLessThan((await surface.boundingBox())!.x);
  });
}
