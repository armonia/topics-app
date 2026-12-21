/**
 * @covers CONN-01 CONN-02
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadConnections,
  newConnection,
  runConnectionsRound,
  saveConnections,
  type CommandRunner,
} from "./connections-registry";

const NOW = Date.parse("2026-12-20T10:00:00Z");

function setup(init: Partial<ReturnType<typeof newConnection> & object> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "conn-"));
  const file = join(dir, "connections.json");
  const row = { ...newConnection({ name: "x", checkCommand: ["check"], renewCommand: ["renew"] })!, lastRenewAt: new Date(NOW - 3600_000).toISOString(), ...init };
  saveConnections([row], file);
  return { file, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function runner(script: { check: Array<{ code: number; stdout?: string }>; renewCode?: number }) {
  const calls: string[] = [];
  let c = 0;
  const run: CommandRunner = async (argv) => {
    calls.push(argv[0]);
    if (argv[0] === "renew") return { code: script.renewCode ?? 0, stdout: "" };
    const r = script.check[Math.min(c++, script.check.length - 1)];
    return { code: r.code, stdout: r.stdout ?? "" };
  };
  return { run, calls };
}

describe("connections registry round", () => {
  test("a failing check goes to expired and the renew command runs once", async () => {
    const s = setup();
    const r = runner({ check: [{ code: 1 }], renewCode: 1 });
    const [row] = await runConnectionsRound({ run: r.run, now: () => NOW, file: s.file });
    expect(row.status).toBe("expired");
    expect(r.calls.filter((c) => c === "renew").length).toBe(1);
    s.cleanup();
  });

  test("a second failing round asks for the person", async () => {
    const s = setup();
    const r = runner({ check: [{ code: 1 }], renewCode: 1 });
    let asked = 0;
    await runConnectionsRound({ run: r.run, now: () => NOW, file: s.file, onNeedsPerson: () => asked++ });
    const [row] = await runConnectionsRound({ run: r.run, now: () => NOW, file: s.file, onNeedsPerson: () => asked++ });
    expect(row.status).toBe("needs-person");
    expect(asked).toBe(1);
    s.cleanup();
  });

  test("a connection expiring within 24 hours is renewed ahead of time", async () => {
    const s = setup();
    const soon = new Date(NOW + 3600_000).toISOString();
    const r = runner({ check: [{ code: 0, stdout: JSON.stringify({ expiresAt: soon }) }, { code: 0, stdout: JSON.stringify({ expiresAt: new Date(NOW + 30 * 86400_000).toISOString() }) }] });
    const [row] = await runConnectionsRound({ run: r.run, now: () => NOW, file: s.file });
    expect(r.calls.filter((c) => c === "renew").length).toBe(1);
    expect(row.status).toBe("expiring");
    expect(Date.parse(row.expiresAt!)).toBeGreaterThan(NOW + 86400_000);
    s.cleanup();
  });

  test("a valid connection far from expiry is left alone", async () => {
    const s = setup();
    const r = runner({ check: [{ code: 0 }] });
    const [row] = await runConnectionsRound({ run: r.run, now: () => NOW, file: s.file });
    expect(r.calls).toEqual(["check"]);
    expect(row.status).toBe("valid");
    s.cleanup();
  });

  test("not renewed for 24 hours renews even when valid", async () => {
    const s = setup({ lastRenewAt: new Date(NOW - 25 * 3600_000).toISOString() });
    const r = runner({ check: [{ code: 0 }] });
    await runConnectionsRound({ run: r.run, now: () => NOW, file: s.file });
    expect(r.calls.filter((c) => c === "renew").length).toBe(1);
    s.cleanup();
  });

  test("a recovery clears the alert by itself", async () => {
    const s = setup({ status: "needs-person", failedRounds: 2 });
    const r = runner({ check: [{ code: 1 }, { code: 0 }] });
    let recovered = 0;
    const [row] = await runConnectionsRound({ run: r.run, now: () => NOW, file: s.file, onRecovered: () => recovered++ });
    expect(row.status).toBe("valid");
    expect(row.failedRounds).toBe(0);
    expect(recovered).toBe(1);
    expect(loadConnections(s.file)[0].status).toBe("valid");
    s.cleanup();
  });
});
