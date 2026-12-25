/**
 * @covers RUSTSRV-03
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rustFrontEnabled, rustGateEnabled, startRustFront } from "./rust-front";

let dir = "";
let fake = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fake-front-"));
  fake = join(dir, process.platform === "win32" ? "fake-front.exe" : "fake-front");
  execFileSync(process.execPath, ["build", "--compile", "--outfile", fake, join(import.meta.dir, "../../tests/fixtures/fake-rust-front.ts")], { stdio: "ignore" });
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a front that never says it is ready is not waited for, and Bun is not asked to take over", async () => {
  let gaveUp = 0;
  const front = await startRustFront({ binary: fake, env: { ...process.env, FAKE_FRONT_MODE: "silent" }, onGiveUp: () => gaveUp++, log: () => {} });
  expect(front).toBeNull();
  expect(gaveUp).toBe(0);
});

test("a front that dies five times in a row is given up, once", async () => {
  const lines: string[] = [];
  const gaveUp = Promise.withResolvers<void>();
  let times = 0;
  const front = await startRustFront({
    binary: fake,
    env: { ...process.env, PORT: "1" },
    onGiveUp: () => { times++; gaveUp.resolve(); },
    log: (line) => lines.push(line),
  });
  expect(front?.port).toBe(1);
  await gaveUp.promise;
  await Bun.sleep(300);
  expect(times).toBe(1);
  expect(lines.filter((line) => line.includes("restarting"))).toHaveLength(5);
  front!.stop();
}, 60_000);

test("off unless the setting says so", () => {
  for (const row of [null, undefined, "{}", "null", "not json", `{"rustFrontEnabled":"yes"}`]) expect(rustFrontEnabled({}, row)).toBe(false);
  expect(rustFrontEnabled({}, `{"rustFrontEnabled":true}`)).toBe(true);
});

test("the environment wins, in both directions", () => {
  expect(rustFrontEnabled({ TOPICS_RUST_FRONT: "0" }, `{"rustFrontEnabled":true}`)).toBe(false);
  expect(rustFrontEnabled({ TOPICS_RUST_FRONT: "1" }, null)).toBe(true);
});

test("the gate has its own switch, off unless said, and the environment wins", () => {
  for (const row of [null, "{}", "not json", `{"rustFrontEnabled":true}`, `{"rustGateEnabled":"yes"}`]) expect(rustGateEnabled({}, row)).toBe(false);
  expect(rustGateEnabled({}, `{"rustGateEnabled":true}`)).toBe(true);
  expect(rustGateEnabled({ TOPICS_RUST_GATE: "0" }, `{"rustGateEnabled":true}`)).toBe(false);
  expect(rustGateEnabled({ TOPICS_RUST_GATE: "1" }, null)).toBe(true);
});
