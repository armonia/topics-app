/**
 * The link a refusal sends to a phone, through the real boot of the relay: the installation's own door
 * (`/i/<relayId>`), never the bare relay address, which answers 404 to a phone that never came in.
 *
 * @covers PERSON-SIG-12
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personOnlyBody, setPhoneLinkSource } from "../lib/person-signature";
import { leggiRelayConfig } from "../services/relay-config";
import { bootRelay } from "./relay";

const RELAY = "https://relay.example";
const KEYS = ["TOPICS_RELAY_URL", "TOPICS_QUIET", "TOPICS_SECRETS_DIR"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let stateDir = "";

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "relay-phone-link-"));
  process.env.TOPICS_QUIET = "1";
  delete process.env.TOPICS_SECRETS_DIR;
});
afterEach(() => {
  setPhoneLinkSource(() => null);
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(stateDir, { recursive: true, force: true });
});

/** Boots the relay with no socket (quiet mode) and hands back the switches a test turns. */
async function boot(relayUrl: string | null) {
  if (relayUrl) process.env.TOPICS_RELAY_URL = relayUrl;
  else delete process.env.TOPICS_RELAY_URL;
  const licence = { accessoRemoto: true };
  const ctx = { STATE_DIR: stateDir } as { STATE_DIR: string; relayConfig?: () => unknown };
  await bootRelay({ ctx, licenzaSvc: { stato: () => licence }, portaTunnel: null, useTls: false } as never);
  return { ctx, licence };
}

test("a relay with its identity: the link is the installation's door", async () => {
  await boot(`${RELAY}/`);
  const { relayId, installationId } = await leggiRelayConfig(process.env, stateDir);
  const body = personOnlyBody("this");
  expect(body.link).toBe(`${RELAY}/i/${relayId}`);
  expect(body.error).toContain(`open ${RELAY}/i/${relayId} and`);
  expect(JSON.stringify(body)).not.toContain(installationId);
});

test("a relay with no identity: no link, not the bare address", async () => {
  const { ctx } = await boot(RELAY);
  ctx.relayConfig = () => ({ baseUrl: RELAY, installationId: "inst", relayId: "" });
  const body = personOnlyBody("this");
  expect(body.link).toBeUndefined();
  expect(body.error).not.toContain(RELAY);
});

test("no relay: no link", async () => {
  await boot(null);
  expect(personOnlyBody("this")).not.toHaveProperty("link");
});

test("the licence for the relay ends while the server is up: the link goes with it", async () => {
  const { licence } = await boot(RELAY);
  expect(personOnlyBody("this").link).toBeDefined();
  licence.accessoRemoto = false;
  expect(personOnlyBody("this")).not.toHaveProperty("link");
});
