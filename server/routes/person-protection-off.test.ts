/**
 * The owner of a Mac may work without a signing key: a root-owned file `person-protection` that says `off`,
 * next to the key's anchor. Entered through the real route that lets agents start their own jobs. A file owned
 * by the user, writable by others, saying anything else, or next to a registered key changes nothing.
 *
 * @covers PERSON-SIG-14
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPolicyTestDb, type TestDb } from "../../tests/helpers/permission-policy-db";
import { setRootAnchorForTests, trustFileOwnerForTests } from "../lib/person-key-store";
import { INTERFACE_MARK, newSecureEnclaveKey, personRequest } from "../lib/person-signature-test-support";
import { getAppSettings, updateAppSettings } from "../services/app-settings";
import type { AppContext } from "../types";
import { createAppSettingsRouter } from "./app-settings";

const AUTO = '{"agentJobs":"auto"}';
const savedRequire = process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
let t: TestDb;
let dir = "";
let file = "";

beforeAll(() => { t = openPolicyTestDb(); });
afterAll(() => t.close());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "protection-"));
  chmodSync(dir, 0o755);
  file = join(dir, "person-protection");
  setRootAnchorForTests(join(dir, "person-key.pub"));
  trustFileOwnerForTests(process.getuid?.() ?? 0); // stands in for root, which a test cannot be
  updateAppSettings({ scheduledDelivery: null });
  delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
});
afterEach(() => {
  setRootAnchorForTests(undefined);
  trustFileOwnerForTests(null);
  if (savedRequire === undefined) delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE; else process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = savedRequire;
  rmSync(dir, { recursive: true, force: true });
});

/** `off` as the owner writes it: root-owned (here, whoever runs the test), closed to everybody else. */
function writeOff(text = "off\n", mode = 0o644) { writeFileSync(file, text); chmodSync(file, mode); }

/** The route that lets agents start their own jobs, with no signature: the status, and what was stored. */
async function askAuto(headers: Record<string, string> = INTERFACE_MARK): Promise<[number, string | null]> {
  const router = createAppSettingsRouter({ db: t.db, json: (data: unknown, status = 200) => Response.json(data, { status }), broadcastToAll: () => {} } as unknown as AppContext, { home: "/data/home", osTmp: "/data/os-tmp" });
  const req = await personRequest("PUT", "/api/app-settings", { body: { scheduledDelivery: AUTO }, headers });
  const res = (await router(req, new URL(req.url), "/api/app-settings", "PUT"))!;
  return [res.status, getAppSettings().scheduledDelivery];
}
const PASSED = [200, AUTO] as const;
const REFUSED = [403, null] as const;

describe("PERSON-SIG-14: protection off is a choice only root can write", () => {
  test("with the file, a request of the interface passes unsigned", async () => {
    writeOff();
    expect(await askAuto()).toEqual([...PASSED]);
  });

  test("with the file, an agent's credential and a request with no mark are still refused", async () => {
    writeOff();
    expect(await askAuto({ ...INTERFACE_MARK, "x-daemon-token": "d".repeat(64) })).toEqual([...REFUSED]);
    expect(await askAuto({})).toEqual([...REFUSED]);
  });

  test("without the file it is refused as before", async () => {
    expect(await askAuto()).toEqual([...REFUSED]);
  });

  test("a file the user owns is refused", async () => {
    writeOff();
    trustFileOwnerForTests((process.getuid?.() ?? 0) + 1);
    expect(await askAuto()).toEqual([...REFUSED]);
  });

  test.each([["the group", 0o664], ["everybody", 0o646]])("a file %s can write is refused", async (_who, mode) => {
    writeOff("off\n", mode);
    expect(await askAuto()).toEqual([...REFUSED]);
  });

  test("a folder others can write, and a symlink, are refused", async () => {
    writeOff();
    chmodSync(dir, 0o777);
    expect(await askAuto()).toEqual([...REFUSED]);
    chmodSync(dir, 0o755);
    renameSync(file, `${file}.real`);
    symlinkSync(`${file}.real`, file);
    expect(await askAuto()).toEqual([...REFUSED]);
  });

  test.each(["", "on", "OFF", "off please", "false"])("a file that says %j is refused", async (text) => {
    writeOff(text);
    expect(await askAuto()).toEqual([...REFUSED]);
  });

  test("with a key registered the file counts for nothing", async () => {
    writeOff();
    const anchor = join(dir, "person-key.pub");
    writeFileSync(anchor, `${newSecureEnclaveKey().raw}\n`);
    chmodSync(anchor, 0o644);
    expect(await askAuto()).toEqual([...REFUSED]);
  });

  test("the environment can only close it again", async () => {
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "0";
    expect(await askAuto()).toEqual([...REFUSED]);
    writeOff();
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    expect(await askAuto()).toEqual([...REFUSED]);
  });
});
