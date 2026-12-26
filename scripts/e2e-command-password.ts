/**
 * @covers CHAT-RUN-06
 *
 * CHAT-RUN-06 end to end on the Rust server without Bun, with the real `sudo`.
 *
 * Linux only, started as root on a throwaway machine or container:
 *
 *   sudo sh scripts/install-askpass.sh server-rs/target/debug/topics-askpass
 *   E2E_PORT=13999 TOPICS_PASS_USER=<a user in sudoers, not NOPASSWD> \
 *     TOPICS_PASS_PASSWORD=<its test password> bun scripts/e2e-command-password.ts <out dir>
 *
 * It starts the server as that user, runs `sudo` commands from the chat (wrong
 * password, asked again, right, Cancel, a guest, another window), photographs
 * the field at four widths in both themes, records the video, and looks for the
 * password in the server's files, its log and the arguments and environment of
 * every process of that user.
 */
import { spawn, execFileSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, request as playwrightRequest, type Page } from "@playwright/test";

const user = process.env.TOPICS_PASS_USER!;
const password = process.env.TOPICS_PASS_PASSWORD!;
const port = Number(process.env.E2E_PORT);
if (process.platform !== "linux" || process.getuid!() !== 0 || !user || !password || !port) {
  console.error("needs Linux, root, E2E_PORT, TOPICS_PASS_USER and TOPICS_PASS_PASSWORD");
  process.exit(2);
}
const { resetPaneStore } = await import("../tests/e2e/helpers/api-fixtures");

const repo = resolve(import.meta.dir, "..");
const out = resolve(process.argv[2] ?? "e2e-command-password");
mkdirSync(out, { recursive: true });
const WRONG = "Wrong-Guess_17";
const uid = Number(execFileSync("id", ["-u", user]).toString());
const gid = Number(execFileSync("id", ["-g", user]).toString());

const root = mkdtempSync("/tmp/topics-pass-e2e-");
for (const d of ["home", "data", "topics-home"]) mkdirSync(join(root, d));
execFileSync("chown", ["-R", `${uid}:${gid}`, root]);
chmodSync(root, 0o755);

const base = `http://localhost:${port}`;
const tunnel = `http://localhost:${port + 1}`;
const server = spawn(join(repo, "server-rs/target/debug/topics-server-rs"), [], {
  cwd: repo,
  uid,
  gid,
  detached: true,
  env: {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: join(root, "home"),
    DATA_DIR: join(root, "data"),
    TOPICS_HOME: join(root, "topics-home"),
    APP_DATA_DIR: join(root, "topics-home/app"),
    TOPICS_PUBLIC_DIR: join(repo, "public"),
    PORT: String(port),
    TOPICS_TUNNEL_HTTP_PORT: String(port + 1),
    SERVER_HOST: "127.0.0.1",
    NO_TLS: "1",
    TOPICS_RUST_SOLO: "1",
    TOPICS_E2E: "1",
    TOPICS_PTY_SOCKET: `${root}/pty.sock`,
    TOPICS_AI_BRIDGE_SOCKET: `${root}/ai.sock`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (c) => { log += c; });
server.stderr.on("data", (c) => { log += c; });

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};

/** Every argument list and environment on the machine that holds a secret, looked at while the run goes. */
const seen = new Set<string>();
const sweep = setInterval(() => {
  for (const pid of readdirSync("/proc").filter((n) => /^\d+$/.test(n) && Number(n) !== process.pid)) {
    for (const file of ["cmdline", "environ"]) {
      try {
        const text = readFileSync(`/proc/${pid}/${file}`, "latin1");
        // This script and what started it carry the password by construction.
        if (text.includes("TOPICS_PASS_PASSWORD")) continue;
        if (text.includes(password) || text.includes(WRONG)) seen.add(`${pid}/${file}`);
      } catch { /* gone, or not readable */ }
    }
  }
}, 25);

function filesText(dir: string): string {
  return readdirSync(dir, { withFileTypes: true }).map((e) => {
    try {
      return e.isDirectory() ? filesText(join(dir, e.name)) : e.isFile() ? readFileSync(join(dir, e.name), "latin1") : "";
    } catch { return ""; }
  }).join("\n");
}

const OK = "sudo -k id -un";
const REFUSED = "echo before-asking; sudo -k echo never-printed; echo after-sudo";
const REPLY = ["This needs administrator rights:", "```bash", OK, "```", "And this:", "```bash", REFUSED, "```"].join("\n");

const block = (page: Page, command: string) => page.locator(".code-block-wrapper").filter({ has: page.locator("pre", { hasText: command }) });
const runOf = (page: Page, command: string) => block(page, command).locator('[data-testid="command-run"]');
async function press(page: Page, command: string, button: "code-run" | "command-run-rerun") {
  await block(page, command).locator(`[data-testid="${button}"]`).click();
  await block(page, command).locator('[data-testid="command-run-confirm-run"]').click();
}
async function openChat(page: Page) {
  await page.waitForTimeout(2000);
  if (await block(page, OK).count()) return;
  await page.mouse.click(190, 23); // the search button of the column
  await page.waitForTimeout(500);
  await page.keyboard.type("Administrator password", { delay: 20 });
  await page.waitForTimeout(800);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1500);
}
const field = (page: Page, command: string) => runOf(page, command).locator('[data-testid="command-run-password"]');

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/topics`)).ok) break; } catch { /* not listening yet */ }
    if (i > 200 || server.exitCode !== null) throw new Error(`no server:\n${log.slice(-3000)}`);
    await Bun.sleep(100);
  }
  const api = await playwrightRequest.newContext();
  const made = await api.post(`${base}/api/topics`, { data: { name: "Administrator password" } });
  const topic = (await made.json()) as { id: string; sessionKey: string };
  const dbFile = readdirSync(join(root, "data")).find((f) => f.endsWith(".db"))!;
  const db = new Database(join(root, "data", dbFile));
  db.run("PRAGMA busy_timeout = 5000");
  db.run("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES (?, ?, 'assistant', ?, ?, 1)",
    ["reply-1", topic.sessionKey, REPLY, new Date().toISOString()]);
  db.close();
  const firstRun = await api.put(`${base}/api/app-settings`, { headers: { "X-Topics-Action-Origin": "interface" }, data: { firstRunDoneAt: new Date().toISOString() } });
  check(firstRun.ok(), `first run marked done (${firstRun.status()})`);
  await resetPaneStore(api, [topic.id]);

  const browser = await chromium.launch({ executablePath: process.env.TOPICS_CHROMIUM || undefined });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark", locale: "it-IT", recordVideo: { dir: out, size: { width: 1440, height: 900 } } });
  const page = await context.newPage();
  await page.goto(base);
  await openChat(page);
  await block(page, OK).locator('[data-testid="code-run"]').waitFor({ timeout: 20_000 });

  await press(page, OK, "code-run");
  const input = field(page, OK).locator('[data-testid="command-run-password-input"]');
  await input.waitFor({ timeout: 10_000 });
  check(/aspetta la password/i.test(await runOf(page, OK).locator('[data-testid="command-run-outcome"]').innerText()), "the header says it waits for the password");
  check((await input.getAttribute("type")) === "password", "the field is masked");
  check(await input.evaluate((el) => el === document.activeElement), "the field has the focus when nothing else did");
  check((await field(page, OK).locator('[data-testid="command-run-password-command"]').innerText()).includes("sudo -k id -un"), "the line of the sudo that asks is shown");

  // Another window of the same owner sees that it waits, not the field.
  const other = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "it-IT" })).newPage();
  await other.goto(base);
  await openChat(other);
  await runOf(other, OK).locator('[data-testid="command-run-password-elsewhere"]').waitFor({ timeout: 15_000 });
  check((await field(other, OK).count()) === 0, "another window has no field");
  await other.context().close();

  await input.fill(WRONG);
  await input.press("Enter");
  check((await input.inputValue()) === "", "the field empties once sent");
  await field(page, OK).locator('[data-testid="command-run-password-error"]', { hasText: "Password sbagliata, riprova" }).waitFor({ timeout: 15_000 });
  check(true, "a wrong password is asked again");
  await page.waitForTimeout(1200);
  await input.fill(password);
  await field(page, OK).locator('[data-testid="command-run-password-confirm"]').click();
  await runOf(page, OK).and(page.locator('[data-status="done"]')).waitFor({ timeout: 20_000 });
  check((await runOf(page, OK).locator('[data-testid="command-run-outcome"]').innerText()) === "exit 0", "the right one ends with exit 0");
  check((await runOf(page, OK).locator('[data-testid="command-run-output"]').innerText()).includes("root"), "the command ran as root");
  check((await field(page, OK).count()) === 0, "the field is gone");
  await page.waitForTimeout(800);
  const video = page.video()!;

  // Photos of a question, then of a refused password, at four widths in both themes.
  const photos = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: "it-IT", colorScheme: "light" });
  const shot = await photos.newPage();
  await shot.goto(base);
  await openChat(shot);
  await press(shot, OK, "command-run-rerun");
  const shotField = field(shot, OK);
  await shotField.locator('[data-testid="command-run-password-input"]').fill(WRONG);
  await shotField.locator('[data-testid="command-run-password-input"]').press("Enter");
  await shotField.locator('[data-testid="command-run-password-error"]', { hasText: "riprova" }).waitFor({ timeout: 15_000 });
  for (const theme of ["light", "dark"] as const) {
    await shot.emulateMedia({ colorScheme: theme });
    for (const [width, height] of [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const) {
      await shot.setViewportSize({ width, height });
      await shot.waitForTimeout(500);
      await shotField.scrollIntoViewIfNeeded();
      await shot.screenshot({ path: join(out, `password-${width}-${theme}.jpg`), type: "jpeg", quality: 80 });
    }
    await shot.setViewportSize({ width: 375, height: 812 });
    await shot.waitForTimeout(300);
    const sizes = await shotField.locator('input, [data-testid="command-run-password-confirm"], [data-testid="command-run-password-cancel"]').evaluateAll((els) => els.map((e) => ({ h: e.getBoundingClientRect().height, font: parseFloat(getComputedStyle(e).fontSize), tag: e.tagName })));
    check(sizes.every((s) => s.h >= 44) && sizes.filter((s) => s.tag === "INPUT").every((s) => s.font >= 16), `375 ${theme}: targets of 44px and field text of 16px (${JSON.stringify(sizes)})`);
  }
  await shot.setViewportSize({ width: 1440, height: 900 });
  await shotField.locator('[data-testid="command-run-password-cancel"]').click();
  await runOf(shot, OK).and(shot.locator('[data-status="cancelled"]')).waitFor({ timeout: 20_000 });
  await photos.close();

  // Cancel with Esc says so, and nothing after the sudo runs.
  await press(page, REFUSED, "code-run");
  await field(page, REFUSED).locator('[data-testid="command-run-password-input"]').press("Escape");
  await runOf(page, REFUSED).and(page.locator('[data-status="cancelled"]')).waitFor({ timeout: 20_000 });
  check(/Annullato: password non inserita/.test(await runOf(page, REFUSED).locator('[data-testid="command-run-outcome"]').innerText()), "Cancel says the password was not entered");
  const refusedOutput = await runOf(page, REFUSED).locator('[data-testid="command-run-output"]').innerText();
  check(refusedOutput.includes("before-asking") && !refusedOutput.includes("never-printed") && !refusedOutput.includes("after-sudo"), "nothing from the sudo on ran");

  // A guest the chat is shared with: no field, no list, no answer.
  await press(page, REFUSED, "command-run-rerun");
  await field(page, REFUSED).waitFor({ timeout: 10_000 });
  const asked = (await (await api.post(`${tunnel}/api/auth/pair/request`, { data: { name: "guest phone" } })).json()) as { requestId: string; claim: string };
  const approved = (await (await api.post(`${base}/api/auth/pair/approve`, { data: { requestId: asked.requestId, personName: "A guest" } })).json()) as { deviceId: string; role: string };
  check(approved.role === "guest", "the paired device is a guest");
  const status = await api.get(`${tunnel}/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`);
  const cookie = (status.headers()["set-cookie"] ?? "").split(";")[0]!;
  await api.post(`${base}/api/auth/shares`, { data: { subjectType: "device", subjectId: approved.deviceId, resourceType: "topic", resourceId: topic.id } });
  const path = `/api/sessions/${encodeURIComponent(topic.sessionKey)}/command-runs`;
  const guest = await playwrightRequest.newContext({ extraHTTPHeaders: { Cookie: cookie } });
  const listed = await guest.get(`${tunnel}${path}?messageId=reply-1`);
  const answered = await guest.post(`${tunnel}${path}/any/password`, { headers: { "X-Topics-Action-Origin": "interface" }, data: { promptId: "x", password: WRONG } });
  check(listed.status() === 403 && answered.status() === 403, `a guest is refused (${listed.status()}, ${answered.status()})`);
  await runOf(page, REFUSED).locator('[data-testid="command-run-stop"]').click();
  await runOf(page, REFUSED).and(page.locator('[data-status="stopped"]')).waitFor({ timeout: 20_000 });

  await context.close();
  renameSync(await video.path(), join(out, "wrong-retry-right.webm"));
  // The other windows' recordings are not the proof.
  for (const f of readdirSync(out)) if (f.startsWith("page@")) rmSync(join(out, f));
  await browser.close();
  await guest.dispose();
  await api.dispose();

  const files = filesText(root);
  check(files.includes("never-printed"), "the server's files were read (the reply is in them)");
  check(!files.includes(password) && !files.includes(WRONG), "no password in the database, its journal or any file of the server");
  check(!log.includes(password) && !log.includes(WRONG), "no password in the server's log");
  check(seen.size === 0, `no password in any argument list or environment (${[...seen].join(", ")})`);
} catch (error) {
  failures++;
  console.error(error);
  console.error(log.slice(-3000));
} finally {
  clearInterval(sweep);
  try { process.kill(-server.pid!, "SIGTERM"); } catch { /* already gone */ }
  writeFileSync(join(out, "server.log"), log);
  rmSync(root, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
