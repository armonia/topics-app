/**
 * @covers CHAT-RUN-06
 *
 * The confirmation from a phone, end to end: Chromium with a virtual
 * authenticator as the phone's passkey, the Rust server without Bun, and the
 * Mac service's own Swift flow (`services/admin-mac/bench.swift`: nothing runs
 * as root) verifying the signature. The page comes in by the tunnel's door, as
 * a paired phone does, with the phone switched on. Not a phone: Face ID itself
 * is tried on one.
 *
 *   swiftc -parse-as-library services/admin-mac/{request,passkey,caller,bench}.swift -o /tmp/bench
 *   bun run build:client && (cd server-rs && cargo build)
 *   E2E_PORT=13999 bun scripts/e2e-command-confirm.ts <out dir>
 *
 * `TOPICS_BENCH_CMD` (a JSON array) starts the bench another way, for instance
 * from a Swift container that shares /tmp. It takes the photos of the question
 * at four widths in both themes.
 */
import { spawn } from "node:child_process";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, request as playwrightRequest, type Page } from "@playwright/test";

const port = Number(process.env.E2E_PORT);
if (!port) {
  console.error("needs E2E_PORT");
  process.exit(2);
}
const { resetPaneStore } = await import("../tests/e2e/helpers/api-fixtures");

const repo = resolve(import.meta.dir, "..");
const out = resolve(process.argv[2] ?? "e2e-command-confirm");
mkdirSync(out, { recursive: true });

const root = mkdtempSync("/tmp/topics-confirm-e2e-");
for (const d of ["home", "data", "topics-home", "anchor"]) mkdirSync(join(root, d), { mode: 0o755 });
const passkeys = join(root, "anchor/person-passkeys");
const socket = join(root, "admin.sock");
const windows = join(root, "windows");
const writeSwitch = () => writeFileSync(join(root, "anchor/person-phone-run"), "on\n", { mode: 0o644 });
const base = `http://localhost:${port}`;
/** Where the phone reaches the server: the door of the other devices. */
const phoneBase = `http://localhost:${port + 1}`;

const bench = JSON.parse(process.env.TOPICS_BENCH_CMD ?? '["/tmp/bench"]') as string[];
const service = spawn(bench[0]!, [...bench.slice(1), "serve", socket, "any", windows, passkeys, "60"], { stdio: "ignore" });
const server = spawn(join(repo, "server-rs/target/debug/topics-server-rs"), [], {
  cwd: repo,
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
    TOPICS_ADMIN_BENCH: socket,
    TOPICS_ADMIN_BENCH_PASSKEYS: join(root, "anchor"),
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

const COMMAND = "sudo launchctl kickstart -k system/com.example.studio-sync";
const REPLY = ["The sync service has to be restarted:", "```bash", COMMAND, "```"].join("\n");

const block = (page: Page) => page.locator(".code-block-wrapper").filter({ has: page.locator("pre", { hasText: COMMAND }) });
const runOf = (page: Page) => block(page).locator('[data-testid="command-run"]');
const question = (page: Page) => runOf(page).locator('[data-testid="command-run-confirm"]');
async function press(page: Page, button: "code-run" | "command-run-rerun") {
  await block(page).locator(`[data-testid="${button}"]`).click();
  await block(page).locator('[data-testid="command-run-confirm-run"]').click();
}
const ended = (page: Page, status: string) => runOf(page).and(page.locator(`[data-status="${status}"]`)).waitFor({ timeout: 20_000 });
const outcome = (page: Page) => runOf(page).locator('[data-testid="command-run-outcome"]').innerText();

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/api/topics`)).ok && existsSync(socket)) break; } catch { /* not listening yet */ }
    if (i > 300 || server.exitCode !== null) throw new Error(`no server:\n${log.slice(-3000)}`);
    await Bun.sleep(100);
  }
  const api = await playwrightRequest.newContext();
  const made = await api.post(`${base}/api/topics`, { data: { name: "Administrator confirmation" } });
  const topic = (await made.json()) as { id: string; sessionKey: string };
  const dbFile = readdirSync(join(root, "data")).find((f) => f.endsWith(".db"))!;
  const db = new Database(join(root, "data", dbFile));
  db.run("PRAGMA busy_timeout = 5000");
  db.run("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES (?, ?, 'assistant', ?, ?, 1)",
    ["reply-1", topic.sessionKey, REPLY, new Date().toISOString()]);
  // The owner's paired phone.
  const now = Date.now();
  db.run("INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'me', ?, ?)", [now, now]);
  db.run("INSERT INTO installation_owners (person_id, added_at) VALUES ('me', ?)", [now]);
  db.run("INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, person_id) VALUES ('phone', 'phone', ?, ?, ?, 'me')",
    [new Bun.CryptoHasher("sha256").update("phone-token").digest("hex"), now, now]);
  db.close();
  await api.put(`${base}/api/app-settings`, { headers: { "X-Topics-Action-Origin": "interface" }, data: { firstRunDoneAt: new Date().toISOString() } });
  await resetPaneStore(api, [topic.id]);

  const browser = await chromium.launch({ executablePath: process.env.TOPICS_CHROMIUM || undefined });
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, hasTouch: true, locale: "it-IT", colorScheme: "dark",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });
  await context.addCookies([{ name: "topics_device", value: "phone-token", url: phoneBase }]);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await page.goto(phoneBase);

  // The registration the administrator prompt of the Mac would confirm.
  const entry = await page.evaluate(async () => {
    const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const made = (await navigator.credentials.create({
      publicKey: {
        rp: { id: location.hostname, name: "Topics" }, user: { id: new Uint8Array(16), name: "topics", displayName: "Topics" },
        challenge: new Uint8Array(32), pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required" },
      },
    })) as PublicKeyCredential;
    const origin = b64(new TextEncoder().encode(location.origin).buffer as ArrayBuffer);
    return `${b64(made.rawId)}:${b64((made.response as AuthenticatorAttestationResponse).getPublicKey()!)}:${location.hostname}:${origin}`;
  });
  writeFileSync(passkeys, entry + "\n", { mode: 0o644 });
  writeSwitch();

  await page.waitForTimeout(1500);
  if (!(await block(page).count())) {
    await page.goto(`${phoneBase}/?topic=${topic.id}`);
    await page.waitForTimeout(1500);
  }
  if (!(await block(page).count())) {
    await page.keyboard.press("Control+k");
    await page.waitForTimeout(500);
    await page.keyboard.type("Administrator confirmation", { delay: 20 });
    await page.waitForTimeout(800);
    await page.keyboard.press("Enter");
  }
  await block(page).locator('[data-testid="code-run"]').waitFor({ timeout: 20_000 });

  await press(page, "code-run");
  await question(page).waitFor({ timeout: 15_000 });
  check((await question(page).locator('[data-testid="command-run-confirm-command"]').innerText()) === COMMAND, "the whole command is shown");
  check(/aspetta la tua conferma/i.test(await outcome(page)), "the header says it waits for the person");
  const sign = question(page).locator('[data-testid="command-run-confirm-sign"]');
  check((await sign.innerText()) === "Conferma con Face ID", "an iPhone is asked for Face ID");
  const heights = await question(page).locator('[data-testid^="command-run-confirm-sign"], [data-testid="command-run-confirm-cancel"]').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  check(heights.every((h) => h >= 44), `targets of 44px (${heights})`);
  for (const theme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const [width, height] of [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(500);
      await question(page).scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(out, `confirm-${width}-${theme}.jpg`), type: "jpeg", quality: 80 });
    }
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(500);
  await sign.click();
  await ended(page, "done");
  check((await outcome(page)) === "exit 0", "signed: it ran, exit 0");
  check((await runOf(page).locator('[data-testid="command-run-output"]').innerText()).includes(`ran:${COMMAND}`), "the service ran exactly that command");

  await press(page, "command-run-rerun");
  await question(page).locator('[data-testid="command-run-confirm-cancel"]').click();
  await ended(page, "cancelled");
  check((await outcome(page)) === "Annullato", "Cancel says so");
  check(!(await runOf(page).locator('[data-testid="command-run-output"]').innerText()).includes("ran:"), "and nothing ran");

  await press(page, "command-run-rerun");
  // Off only once the question is up: the Run itself is signed too.
  await question(page).waitFor({ timeout: 15_000 });
  await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false });
  await question(page).locator('[data-testid="command-run-confirm-sign"]').click();
  await question(page).locator('[data-testid="command-run-confirm-error"]', { hasText: "Non confermato" }).waitFor({ timeout: 15_000 });
  check(true, "a passkey that does not verify the person confirms nothing, and it says so");
  await runOf(page).locator('[data-testid="command-run-stop"]').click();
  await ended(page, "stopped");

  check(!existsSync(windows) || readFileSync(windows, "utf8") === "", "no window was opened on the Mac");
  await browser.close();
  await api.dispose();
} catch (error) {
  failures++;
  console.error(error);
  console.error(log.slice(-3000));
} finally {
  try { process.kill(-server.pid!, "SIGTERM"); } catch { /* already gone */ }
  service.kill("SIGTERM");
  rmSync(root, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
