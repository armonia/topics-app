import { test } from "./fixtures/infra.fixture";
import { expect } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";

// Confine ermetico: questo file riparte dalla baseline del globalSetup, non
// dallo stato lasciato dalle spec precedenti. Vedi fixtures/hermetic.ts.
hermetic(test);

// The Cron panel is gone (HUBBR-14): the Jarvis jobs and their commands
// live in Automazioni, and tests/e2e/automations.spec.ts covers CRON-01,
// CRONUI-01 and CRONUI-01b there.

// Il pannello «Accesso remoto» NON esiste più, e non è una svista.
// Il prodotto è stato cancellato in `005c93e5` (RemoteAccessPanel.tsx,
// server/routes/remote.ts, lib/tailscale-bin.ts, la voce nel menu Topics ▾) e il
// requisito è stato RITIRATO formalmente in `ce456581`:
// `openspec/changes/device-auth/specs/remote-access/spec-removal.md` elenca
// REMOTE-01 e LAN-OPEN-03 sotto «## REMOVED Requirements». Motivo registrato lì:
// il tunnel terminava sulla macchina e inoltrava a loopback, quindi ogni
// richiesta si presentava al server come LOCALE — la classe più fidata, quella
// che apre gli endpoint del daemon. Rovesciava il confine di fiducia invece di
// estenderlo, dietro un click in un menu.
// I tre test REMOTE-01/02/03 che stavano qui coprivano quel pannello e sono stati
// tolti con esso. Quello che li sostituisce è AUTH-01..04: si raggiunge il server
// sulla rete locale e si autorizza il dispositivo una volta.

test.describe("The state of this installation", () => {
  test("STATUS-04: PTY bridge failure is visible and recovers", async ({ page, infraPage, request }) => {
    test.info().annotations.push({ type: "spec", description: "SYSTEM-03" });
    const setBridge = async (enabled: boolean | null) => {
      const socketPath = enabled === false ? "/tmp/topics-e2e-missing-pty-bridge.sock" : null;
      const response = await request.post("/api/test/system/pty-bridge", { data: { socketPath } });
      expect(response.ok()).toBeTruthy();
    };

    await setBridge(false);
    try {
      await page.goto("/");
      const health = await infraPage.openHealth();
      const row = health.getByTestId("settings-health-service-pty-bridge");
      await expect(row).toHaveAttribute("data-severity", "error");
      // The catalogue's words for `socket-missing` (it-IT, the e2e locale): the reason and the remedy.
      await expect(row).toContainText("Socket del bridge assente.");
      await expect(row.getByText("Riavvia il bridge.")).toBeVisible();

      await setBridge(true);
      await health.getByTestId("settings-health-recheck").click();
      const fine = health.getByTestId("settings-health-ok-pty-bridge");
      await expect(fine).toHaveAttribute("data-state", "ok", { timeout: 10_000 });
      await expect(fine).toContainText("Il socket accetta connessioni.");
      await expect(row).toHaveCount(0);
    } finally {
      await setBridge(null);
    }
  });

  test("STATUS-01: the page says the open tabs and the archived chats, and nothing of the machine's services", async ({
    page,
    infraPage,
  }) => {
    test.info().annotations.push({ type: "spec", description: "SYSTEM-01" });
    await infraPage.mockSystemStatus();
    await page.goto("/");
    const panel = await infraPage.openInstallation();
    // No Gateway, no server uptime, no Cron Jobs: the gateway and the server
    // are services of the machine's Processes view, the jobs live in Automations.
    await expect(panel.getByText(/Gateway|uptime|Cron Jobs/)).toHaveCount(0);
    // Archived: totalCount(12) − activeCount(5) = 7.
    await expect(panel.getByTestId("settings-fact-archived")).toContainText("7 su 12");
    // Open tabs: every kind of pane of this window (paneStore-driven count).
    await expect(panel.getByTestId("settings-fact-tabs")).toHaveText(/Schede aperte\s*\d+/);
  });

  test("RUSTSRV-04: the access gate switch is off, and offered only behind the Rust front", async ({ page, infraPage }) => {
    test.info().annotations.push({ type: "spec", description: "RUSTSRV-04" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await infraPage.openInstallation();
    const front = page.getByTestId("perf-rust-front");
    const gate = page.getByTestId("perf-rust-gate");
    await expect(gate).toHaveCount(0);

    await front.click();
    try {
      await expect(gate).toHaveAttribute("aria-checked", "false");
      await gate.scrollIntoViewIfNeeded();
      await page.screenshot({ path: "test-results/visual-proof/rust-gate-switch-1440.png" });
    } finally {
      // Back off, and wait for it to reach the server: the setting is saved with a delay.
      const saved = page.waitForResponse((r) => r.url().includes("/api/ui-state") && r.request().method() !== "GET");
      await front.click();
      await saved;
    }
  });

  test("STATUS-03: Nothing restarts from the page", async ({
    page,
    infraPage,
  }) => {
    test.info().annotations.push({ type: "spec", description: "SYSTEM-01" });
    await infraPage.mockSystemStatus();
    await page.goto("/");
    const panel = await infraPage.openInstallation();
    await expect(panel.getByTestId("settings-fact-archived")).toBeVisible();
    await expect(page.getByTestId("settings-section-system").getByRole("button", { name: /Riavvia/ })).toHaveCount(0);
  });
});
