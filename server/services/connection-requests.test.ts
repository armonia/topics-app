/**
 * The person's request for a connection only a person can fix: opened once,
 * pushed with service and account, closed by a recovery.
 *
 * @covers CONN-05
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newConnection, runConnectionsRound, saveConnections, type CommandRunner } from "./connections-registry";
import { answerRequest, connectionAlertHandlers, loadRequests, pendingRequests, type RequestPush } from "./connection-requests";

const NOW = Date.parse("2026-12-20T10:00:00Z");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function setup(account?: string) {
  const dir = mkdtempSync(join(tmpdir(), "conn-req-"));
  dirs.push(dir);
  const connectionsFile = join(dir, "connections.json");
  const requestsFile = join(dir, "connection-requests.json");
  const row = { ...newConnection({ name: "Service A", checkCommand: ["check"], renewCommand: ["renew"], ...(account ? { account } : {}) })!, lastRenewAt: new Date(NOW - 3600_000).toISOString() };
  saveConnections([row], connectionsFile);
  return { connectionsFile, requestsFile, row };
}

/** A runner whose check passes only when `healthy()` says so. */
function runner(healthy: () => boolean) {
  const calls: string[] = [];
  const run: CommandRunner = async (argv) => {
    calls.push(argv[0]);
    if (argv[0] === "renew") return { code: 0, stdout: "" };
    return { code: healthy() ? 0 : 1, stdout: "" };
  };
  return { run, calls };
}

describe("CONN-05: a connection that needs the person asks them once, on the phone", () => {
  test("two failing rounds open ONE request, and the push names service and account", async () => {
    const s = setup("account-label");
    const pushes: RequestPush[] = [];
    const alerts = connectionAlertHandlers({ file: s.requestsFile, sendPush: (p) => { pushes.push(p); } });
    const { run } = runner(() => false);
    for (let i = 0; i < 4; i++) await runConnectionsRound({ run, file: s.connectionsFile, now: () => NOW, ...alerts });
    const pending = pendingRequests(s.requestsFile);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ connectionId: s.row.id, service: "Service A", account: "account-label", status: "pending" });
    expect(pushes).toHaveLength(1);
    expect(pushes[0].title).toContain("Service A");
    expect(pushes[0].title).toContain("account-label");
    expect(statSync(s.requestsFile).mode & 0o777).toBe(0o600);
  });

  test("the same edge twice does not open a second request nor push again", () => {
    const s = setup();
    const pushes: RequestPush[] = [];
    const alerts = connectionAlertHandlers({ file: s.requestsFile, sendPush: (p) => { pushes.push(p); } });
    alerts.onNeedsPerson({ ...s.row, status: "needs-person" });
    alerts.onNeedsPerson({ ...s.row, status: "needs-person" });
    expect(pendingRequests(s.requestsFile)).toHaveLength(1);
    expect(pushes).toHaveLength(1);
    // Without an account the push names the service only.
    expect(pushes[0].title).toBe("Service A: serve la tua conferma");
  });

  test("a connection that recovers by itself closes its pending request", async () => {
    const s = setup();
    let ok = false;
    const alerts = connectionAlertHandlers({ file: s.requestsFile, sendPush: () => {} });
    const { run } = runner(() => ok);
    await runConnectionsRound({ run, file: s.connectionsFile, now: () => NOW, ...alerts });
    await runConnectionsRound({ run, file: s.connectionsFile, now: () => NOW, ...alerts });
    expect(pendingRequests(s.requestsFile)).toHaveLength(1);
    ok = true;
    await runConnectionsRound({ run, file: s.connectionsFile, now: () => NOW, ...alerts });
    expect(pendingRequests(s.requestsFile)).toHaveLength(0);
    expect(loadRequests(s.requestsFile)[0].status).toBe("resolved-by-recovery");
  });

  test("approve runs the renewal once and closes the request when the check passes; refuse just closes", async () => {
    const s = setup();
    const alerts = connectionAlertHandlers({ file: s.requestsFile, sendPush: () => {} });
    alerts.onNeedsPerson({ ...s.row, status: "needs-person" });
    const id = pendingRequests(s.requestsFile)[0].id;
    let renewed = 0;
    const { run, calls } = runner(() => renewed > 0);
    const counting: CommandRunner = async (argv) => { if (argv[0] === "renew") renewed++; return run(argv); };
    const out = await answerRequest(id, "approve", { run: counting, file: s.requestsFile, connectionsFile: s.connectionsFile, now: () => NOW });
    expect(out.ok).toBe(true);
    expect(calls.filter((c) => c === "renew")).toHaveLength(1);
    expect(loadRequests(s.requestsFile)[0].status).toBe("approved");
    // Already closed: a second answer is refused.
    expect((await answerRequest(id, "refuse", { run, file: s.requestsFile })).ok).toBe(false);

    alerts.onNeedsPerson({ ...s.row, status: "needs-person" });
    const second = pendingRequests(s.requestsFile)[0].id;
    await answerRequest(second, "refuse", { run, file: s.requestsFile });
    expect(loadRequests(s.requestsFile).find((r) => r.id === second)?.status).toBe("refused");
  });
});
