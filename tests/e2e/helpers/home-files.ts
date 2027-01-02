/**
 * The desktop app of this computer, for the specs of the home files: a fake home
 * folder in the test server's own HOME, a key made for the run and registered as
 * the app would, and a shell that signs with it. Nothing here touches the home of
 * whoever runs the suite.
 */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { fakeTauriShell } from "./fake-tauri-shell";
import { bandedPng } from "./png-fixture";
import { E2E_HOME } from "./test-server";

let key: KeyObject | null = null;
const KEY_FILE = join(dirname(E2E_HOME), ".topics-home", "person-key.pub");

/** Registers the run's key once; the server keeps the public half. */
async function registeredKey(request: APIRequestContext, base: string): Promise<KeyObject> {
  if (key) return key;
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  rmSync(KEY_FILE, { force: true });
  const res = await request.post(`${base}/api/person-key`, { data: { publicKey }, headers: { "X-Topics-Action-Origin": "interface" } });
  if (!res.ok()) throw new Error(`test key refused: ${res.status()} ${await res.text()}`);
  key = pair.privateKey;
  return key;
}

/**
 * After every test, passed or not: with a key registered the server asks for a
 * signature that the other specs, on the same server, have no way to give.
 */
export function forgetKey(): void {
  key = null;
  rmSync(KEY_FILE, { force: true });
}

/** The app on this computer, whose person says yes (`confirms`) or closes the request. */
export async function appOnThisComputer(page: Page, request: APIRequestContext, base: string, confirms = true): Promise<void> {
  const privateKey = await registeredKey(request, base);
  await page.exposeFunction("__signForThePerson", (method: string, path: string, bodyHash: string) => {
    if (!confirms) throw new Error("the person closed the request");
    const ts = Date.now();
    const nonce = randomBytes(16).toString("hex");
    return `${ts}.${nonce}.${sign(null, Buffer.from(`v2\n${method}\n${path}\n${bodyHash}\n${ts}\n${nonce}`), privateKey).toString("base64")}`;
  });
  await fakeTauriShell(page, () => (cmd, args) => {
    if (cmd === "person_key_status") return { state: "ok", remedy: null, managed: true };
    if (cmd !== "person_sign") return null;
    const { method, path, bodyHash } = args as { method: string; path: string; bodyHash: string };
    return (window as unknown as { __signForThePerson(m: string, p: string, h: string): Promise<string> }).__signForThePerson(method, path, bodyHash);
  });
}

const AT = (daysAgo: number, hour: number): Date => { const d = new Date(); d.setDate(d.getDate() - daysAgo); d.setHours(hour, 20, 0, 0); return d; };

/** A home folder a person could have, made again for every test. */
export function seedHome(): string {
  const file = (path: string, content: string | Buffer, daysAgo: number, hour: number) => {
    const full = join(E2E_HOME, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    utimesSync(full, AT(daysAgo, hour), AT(daysAgo, hour));
  };
  clearHome();
  for (const folder of ["Desktop", "Documents", "Downloads", "Pictures", "Projects/atelier/client", "Projects/atelier/server", "Projects/atelier/shared", "Projects/atelier/tests"]) mkdirSync(join(E2E_HOME, folder), { recursive: true });
  const readme = "# Atelier\n\nThe shop of a small ceramics studio.\n\n## Start\n\n    bun install\n    bun run dev\n\n## What is where\n\n- `client` the pages\n- `server` orders and stock\n- `shared` what both know\n";
  file("Projects/atelier/README.md", readme, 0, 1);
  file("Projects/atelier/CONTRIBUTING.md", "# How to help\n", 21, 11);
  file("Projects/atelier/package.json", JSON.stringify({ name: "atelier", private: true, scripts: { dev: "bun run server.ts" } }, null, 2) + "\n", 1, 22);
  file("Projects/atelier/server.ts", "import { serve } from \"bun\";\n\nserve({ port: 4000, fetch: () => new Response(\"ok\") });\n", 1, 19);
  file("Projects/atelier/striped-cloth.png", bandedPng(640, 420), 2, 9);
  file("Projects/atelier/.env", "SHOP_KEY=not-a-real-key\n", 3, 9);
  file("Documents/Quote for the exhibition.txt", "Twelve bowls, two vases.\n", 0, 9);
  file("Documents/Letter to the gallery.txt", "Dear all,\n", 5, 16);
  return E2E_HOME;
}

/** What the server keeps of a save of `path` that was interrupted and that it could not finish with certainty. */
export function seedInterruptedSave(path: string, before: string, after: string): void {
  const { dev, ino } = statSync(path);
  const kept = join(E2E_HOME, ".topics", "unfinished-saves", ".topics-secrets", `${dev}-${ino}-aside-0a1b2c3d`);
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, "about.json"), JSON.stringify({ path, at: Date.now() }));
  writeFileSync(join(kept, "before"), before);
  writeFileSync(join(kept, "after"), after);
}

export function clearHome(): void {
  rmSync(join(E2E_HOME, ".topics", "unfinished-saves"), { recursive: true, force: true });
  for (const folder of ["Desktop", "Documents", "Downloads", "Pictures", "Projects", "Archive"]) rmSync(join(E2E_HOME, folder), { recursive: true, force: true });
}

/** Asked until the page is there: an event sent before the app listens is lost, on WebKit a few starts in ten. */
export const openPage = (page: Page): Promise<void> =>
  expect(async () => {
    await page.evaluate(() => { window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "home-files" } })); });
    await expect(page.locator('[data-testid^="home-files"]').first()).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
