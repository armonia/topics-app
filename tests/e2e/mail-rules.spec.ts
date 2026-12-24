/**
 * mail-rules.spec.ts - the list of the mail rules and the history of their actions (rule P9, bar E6 of the
 * mail-for-agents change), at 375 and 1440 px.
 *
 * The e2e server has no mailbox with rules turned on, so the two reads of the panel are answered here
 * (GET /api/mail-rules, GET /api/mail-rules/actions). The video (`video: "on"`) is the proof of the behaviour:
 * the panel opens, shows the rules in order and the history, and a refused save shows the server's reason.
 * The panel offers no way to send a mail: the test looks for one and finds none.
 */
import { test } from "./fixtures/layout.fixture";
import { expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { homedir } from "os";
import { mkdirSync } from "fs";
import { hermetic } from "./fixtures/hermetic";
import { videoIfAllowed } from "./helpers/recording";

hermetic(test);
test.use({ video: videoIfAllowed("on") });

const SHOTS = `${homedir()}/.topics/media/mail-rules`;
const MAILBOX = "posta@example.com";

const RULES = [
  { id: "r1", mailbox: MAILBOX, position: 1, name: "Fatture dei fornitori", condition: { from: "fatture@example.com" }, actions: [{ kind: "alert" }, { kind: "card", projectId: "p1" }], stop: false, enabled: true, createdAt: "2026-11-29T09:00:00Z" },
  { id: "r2", mailbox: MAILBOX, position: 2, name: "Richieste urgenti", condition: { messageClass: "urgent" }, actions: [{ kind: "alert" }, { kind: "draft" }], stop: true, enabled: true, createdAt: "2026-11-29T09:05:00Z" },
];
const ACTIONS = [
  { id: 2, ruleId: "r2", ruleName: "Richieste urgenti", mailbox: MAILBOX, sender: "cliente@example.com", providerId: "m2", kind: "draft", status: "done", detail: null, createdAt: "2026-11-29T10:00:00Z", doneAt: "2026-11-29T10:00:01Z" },
  { id: 1, ruleId: "r1", ruleName: "Fatture dei fornitori", mailbox: MAILBOX, sender: "fatture@example.com", providerId: "m1", kind: "card", status: "failed", detail: "project not found", createdAt: "2026-11-29T09:30:00Z", doneAt: null },
];

test.describe("mail rules panel", () => {
  for (const [width, height] of [[375, 812], [1440, 900]] as const) {
    test(`list and history at ${width}px`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "MAIL-09" });
      mkdirSync(SHOTS, { recursive: true });
      await page.route("**/api/mail-rules/actions*", (route) => route.fulfill({ json: { actions: ACTIONS } }));
      await page.route("**/api/mail-rules", async (route) => {
        if (route.request().method() === "POST") return route.fulfill({ status: 400, json: { error: "refused", message: "class conditions need a model on this mailbox" } });
        return route.fulfill({ json: { rules: RULES, mailboxes: [{ name: MAILBOX, canDraft: true, hasModel: false }] } });
      });
      await page.setViewportSize({ width, height });
      await goToApp(page);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-home", { detail: { home: "mailRules" } })));

      const rows = page.getByTestId("mail-rule");
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText("Fatture dei fornitori");
      await expect(rows.nth(1)).toContainText("Richieste urgenti");
      await expect(page.getByTestId("mail-rules-history-row")).toHaveCount(2);
      await expect(page.getByTestId("mail-rules-history-row").nth(1)).toHaveAttribute("data-status", "failed");
      await page.screenshot({ path: `${SHOTS}/elenco-${width}.png` });

      // No send anywhere: no send button.
      await expect(page.getByTestId("mail-rules").getByRole("button", { name: /^(invia|send)\b/i })).toHaveCount(0);

      await page.getByLabel(/^(nome|name)$/i).fill("Con classe");
      await page.getByLabel(/classe|class \(/i).fill("urgent");
      await page.getByRole("button", { name: /salva la regola|save rule/i }).click();
      await expect(page.getByTestId("mail-rules-error")).toContainText("need a model");
      await page.screenshot({ path: `${SHOTS}/rifiutata-${width}.png` });
    });
  }
});
