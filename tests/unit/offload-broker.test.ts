import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
/** @covers MACHINE-30 */
import { parseOffloadConfig, parseQueueCount, parseRunnerList, runnersToDrop, runnersToLaunch, sshArgs, tunnelArgs, tunnelBackoff } from "../../scripts/offload-broker-core";
import { countLogLines } from "../../scripts/test-placement-report-lib";

const cfg = parseOffloadConfig(
  JSON.stringify({ ssh: { host: "box", user: "ci", port: 2222 }, runnerSlots: 4, tunnel: { localPort: 9000, remoteHost: "127.0.0.1", remotePort: 22 } }),
)!;

describe("offload broker", () => {
  test("rejects invalid or option-like config", () => {
    expect(parseOffloadConfig(null)).toBeNull();
    expect(parseOffloadConfig("{bad")).toBeNull();
    expect(parseOffloadConfig(JSON.stringify({ ssh: { host: "-oProxyCommand=x" }, runnerSlots: 1 }))).toBeNull();
    expect(parseOffloadConfig(JSON.stringify({ ssh: { host: "h" }, runnerSlots: 0 }))).toBeNull();
  });
  test("launches one runner per waiting job within the free slots", () => {
    expect(runnersToLaunch(10, 1, cfg)).toBe(3);
    expect(runnersToLaunch(2, 0, cfg)).toBe(2);
    expect(runnersToLaunch(3, 9, cfg)).toBe(0);
  });
  test("drops idle runners only once the run is over", () => {
    const rs = [{ id: 1, busy: true }, { id: 2, busy: false }];
    expect(runnersToDrop(rs, true)).toEqual([]);
    expect(runnersToDrop(rs, false)).toEqual([2]);
  });
  test("builds ssh and tunnel argv", () => {
    expect(sshArgs(cfg, "true").slice(-4)).toEqual(["-p", "2222", "ci@box", "true"]);
    expect(tunnelArgs(cfg)).toContain("127.0.0.1:9000:127.0.0.1:22");
    expect(tunnelArgs({ ...cfg, tunnel: undefined })).toBeNull();
  });
  test("counts text-log lines by capture group", () => {
    const now = new Date(2026, 0, 2, 12, 0, 0).getTime();
    const text = ["2026-01-02 11:00:00 PASS(solo-mac:x)", "2026-01-02 11:30:00 PASS(solo-mac:y)", "2025-12-01 10:00:00 PASS(old:z)"].join("\n");
    expect([...countLogLines(text, now, 48, /PASS\((\S+?)[):]/)]).toEqual([["solo-mac", 2]]);
  });
  test("parses the runner list strictly and requires all three commands", () => {
    expect(parseRunnerList('[{"id":3,"busy":false}]')).toEqual([{ id: 3, busy: false }]);
    expect(() => parseRunnerList('{"id":3}')).toThrow();
    const base = { ssh: { host: "h" }, runnerSlots: 1 };
    expect(parseOffloadConfig(JSON.stringify({ ...base, commands: { list: "l", start: "s" } }))).toBeNull();
    expect(parseOffloadConfig(JSON.stringify({ ...base, commands: { list: "l", start: "s", drop: "d" } }))).not.toBeNull();
  });
  test("dms posts a notification to Topics for a missing beat file and stays quiet for a fresh one", async () => {
    const got: any[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) { got.push({ path: new URL(req.url).pathname, body: await req.json() }); return Response.json({ ok: true }); } });
    const dir = mkdtempSync(join(tmpdir(), "dms-"));
    const run = (file: string) =>
      Bun.spawn(["bun", "scripts/offload-broker.ts", "dms", file, "--max-minutes", "5", "--topics-url", `http://127.0.0.1:${server.port}`]).exited;
    try {
      expect(await run(join(dir, "missing.beat"))).toBe(0);
      expect(got.length).toBe(1);
      expect(got[0].path).toBe("/api/notifications");
      expect(got[0].body).toMatchObject({ kind: "system", dedupeKey: "maint-stopped" });
      writeFileSync(join(dir, "fresh.beat"), "1");
      expect(await run(join(dir, "fresh.beat"))).toBe(0);
      expect(got.length).toBe(1);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("dms alarms once per outage, not on every relaunch, and again after recovery", async () => {
    const got: any[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) { got.push(await req.json()); return Response.json({ ok: true }); } });
    const dir = mkdtempSync(join(tmpdir(), "dms-once-"));
    const beat = join(dir, "loop.beat");
    const run = () => Bun.spawn(["bun", "scripts/offload-broker.ts", "dms", beat, "--max-minutes", "5", "--topics-url", `http://127.0.0.1:${server.port}`]).exited;
    try {
      for (let i = 0; i < 3; i++) expect(await run()).toBe(0);
      expect(got.length).toBe(1);
      writeFileSync(beat, "1");
      expect(await run()).toBe(0);
      rmSync(beat);
      expect(await run()).toBe(0);
      expect(got.length).toBe(2);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("dms keeps its once-per-outage state when the beat folder does not exist", async () => {
    const got: any[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) { got.push(await req.json()); return Response.json({ ok: true }); } });
    const dir = mkdtempSync(join(tmpdir(), "dms-nodir-"));
    const beat = join(dir, "gone", "loop.beat");
    const run = () => Bun.spawn(["bun", "scripts/offload-broker.ts", "dms", beat, "--max-minutes", "5", "--topics-url", `http://127.0.0.1:${server.port}`]).exited;
    try {
      for (let i = 0; i < 3; i++) expect(await run()).toBe(0);
      expect(got.length).toBe(1);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("dms reaches a self-signed https Topics on loopback when no url is given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dms-tls-"));
    const key = join(dir, "k.pem");
    const pemPath = join(dir, "c.pem");
    const gen = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", pemPath, "-days", "1", "-subj", "/CN=localhost"]);
    expect(gen.exitCode).toBe(0);
    const got: any[] = [];
    const server = Bun.serve({
      port: 0,
      tls: { key: Bun.file(key), cert: Bun.file(pemPath) },
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/heavy-slot") return Response.json({ ok: true });
        got.push({ path: url.pathname, body: await req.json() });
        return Response.json({ ok: true });
      },
    });
    try {
      const code = await Bun.spawn(["bun", "scripts/offload-broker.ts", "dms", join(dir, "missing.beat"), "--max-minutes", "5"], {
        env: { ...process.env, TOPICS_URL: "", PORT: String(server.port) },
      }).exited;
      expect(code).toBe(0);
      expect(got.at(-1)?.path).toBe("/api/notifications");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("queue count is strict and the tunnel backoff grows then resets", () => {
    expect(parseQueueCount("3\n")).toBe(3);
    expect(() => parseQueueCount("many")).toThrow();
    expect(parseOffloadConfig(JSON.stringify({ ssh: { host: "h" }, runnerSlots: 1, queueCommand: "echo 2" }))?.queueCommand).toBe("echo 2");
    expect(tunnelBackoff(1, 2)).toBe(2);
    expect(tunnelBackoff(40, 2)).toBe(60);
    expect(tunnelBackoff(60, 300)).toBe(1);
  });
});
