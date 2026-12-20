/**
 * A run whose historical port is taken moves to a free one instead of failing.
 * Two e2e-driving jobs on the same host used to take the literal 13334 and
 * kill each other's test server (merge queue, 20/12).
 *
 * @covers E2E-LOCK-01
 */
import { afterAll, describe, expect, it } from "bun:test";
import { createServer, type Server } from "node:net";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import {
  candidatePorts,
  DERIVED_PORT_OFFSETS,
  pickE2EPort,
  PICK_WINDOW_BASE,
  PICK_WINDOW_SPAN,
  portIsFreeNow,
  portsOf,
} from "../e2e/helpers/port-pick";
import { hubPortFor, providerApiPortFor, tunnelPortFor } from "../e2e/helpers/test-server";

describe("pickE2EPort", () => {
  it("keeps the historical port when it and its neighbours are free", () => {
    expect(pickE2EPort({ preferred: 13334, seed: "a", isFree: () => true })).toEqual({ port: 13334, how: "preferred" });
  });

  it("moves to another port when 13334 is held by another daemon", () => {
    const taken = new Set([13334]);
    const choice = pickE2EPort({ preferred: 13334, seed: "a", isFree: (p) => !taken.has(p) });
    expect(choice.how).toBe("moved");
    expect(choice.port).not.toBe(13334);
    expect(choice.port).toBeGreaterThanOrEqual(PICK_WINDOW_BASE);
    expect(choice.port).toBeLessThan(PICK_WINDOW_BASE + PICK_WINDOW_SPAN);
  });

  it("moves when only a port DERIVED from 13334 is taken (the server would die at its tunnel)", () => {
    const taken = new Set([tunnelPortFor(13334)]);
    expect(pickE2EPort({ preferred: 13334, seed: "a", isFree: (p) => !taken.has(p) }).how).toBe("moved");
  });

  it("skips a slot of the window whose neighbour is taken", () => {
    const first = candidatePorts(13334, "seed")[1]!;
    const taken = new Set([13334, first + 2000]);
    const choice = pickE2EPort({ preferred: 13334, seed: "seed", isFree: (p) => !taken.has(p) });
    expect(choice.port).not.toBe(first);
    expect(portsOf(choice.port).every((p) => !taken.has(p))).toBe(true);
  });

  it("two runs that both found 13334 busy do not walk the window in step", () => {
    const starts = new Set(["run-1", "run-2", "run-3", "run-4"].map((s) => candidatePorts(13334, s)[1]));
    expect(starts.size).toBeGreaterThan(1);
  });

  it("says so when nothing is free instead of guessing a port", () => {
    expect(() => pickE2EPort({ preferred: 13334, seed: "a", isFree: () => false })).toThrow(/no free e2e port/);
  });

  it("the derived offsets are the ones test-server.ts uses", () => {
    expect(portsOf(13334)).toEqual([13334, tunnelPortFor(13334), hubPortFor(13334), providerApiPortFor(13334)]);
    expect(DERIVED_PORT_OFFSETS).toEqual([1000, 2000, 3000]);
  });

  it("the window clears the dispatch-worktree ports and the CI bands, tunnels and hubs included", () => {
    for (let slot = 0; slot < PICK_WINDOW_SPAN; slot++) {
      for (const p of portsOf(PICK_WINDOW_BASE + slot)) expect(p).toBeGreaterThan(17_200);
    }
  });
});

describe("with a real listener on the preferred port", () => {
  const servers: Server[] = [];
  afterAll(() => { for (const s of servers) s.close(); });

  it("a port a daemon is listening on is not free, and the run starts on another", async () => {
    const holder = createServer();
    servers.push(holder);
    await new Promise<void>((resolve) => holder.listen(0, "0.0.0.0", resolve));
    const busy = (holder.address() as { port: number }).port;
    expect(portIsFreeNow(busy)).toBe(false);

    const choice = pickE2EPort({ preferred: busy, seed: "real", isFree: portIsFreeNow });
    expect(choice.how).toBe("moved");
    expect(choice.port).not.toBe(busy);
  });

  it("test-server.ts, loaded with nothing said and the port busy, writes the choice to E2E_PORT", async () => {
    // A child process: the module reads its environment once, at load.
    const holder = createServer();
    servers.push(holder);
    // On a shared CI host another runner may already hold 13334: listen() then
    // emits "error" (it never rejects), so without this handler the test died on
    // EADDRINUSE instead of taking the "held by someone else" branch below.
    await new Promise<void>((resolve) => {
      holder.once("error", () => resolve());
      holder.listen(13334, "0.0.0.0", () => resolve());
    });
    const held13334 = holder.listening;
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.E2E_PORT;
    delete env.E2E_PORT_PICKED;
    // Not a dispatch worktree whatever the checkout path: the home decides that.
    env.HOME = env.USERPROFILE = tmpdir();
    const r = spawnSync(process.execPath, ["-e", `const m = require("./tests/e2e/helpers/test-server.ts"); console.log(JSON.stringify([m.E2E_PORT, m.E2E_PORT_ORIGIN, process.env.E2E_PORT]));`], { env, encoding: "utf8", cwd: process.cwd() });
    const [port, origin, exported] = JSON.parse(r.stdout.trim().split("\n").pop()!);
    if (held13334) {
      expect(origin).toBe("picked");
      expect(port).not.toBe(13334);
      expect(exported).toBe(String(port));
    } else {
      // 13334 was already held by something else on this machine: the run moved all the same.
      expect(origin === "picked" || origin === "worktree").toBe(true);
    }
  });
});

describe("a free preferred port is written to E2E_PORT too", () => {
  it("test-server.ts, loaded with 13334 free, exports E2E_PORT=13334 so workers do not move", () => {
    const probe = createServer();
    const free = new Promise<boolean>((resolve) => {
      probe.once("error", () => resolve(false));
      probe.listen(13334, "0.0.0.0", () => probe.close(() => resolve(true)));
    });
    return free.then((isFree) => {
      if (!isFree) return; // held by something else on this machine: covered by the busy case
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.E2E_PORT;
      delete env.E2E_PORT_PICKED;
    // Not a dispatch worktree whatever the checkout path: the home decides that.
    env.HOME = env.USERPROFILE = tmpdir();
      const r = spawnSync(process.execPath, ["-e", `const m = require("./tests/e2e/helpers/test-server.ts"); console.log(JSON.stringify([m.E2E_PORT, m.E2E_PORT_ORIGIN, process.env.E2E_PORT]));`], { env, encoding: "utf8", cwd: process.cwd() });
      const [port, origin, exported] = JSON.parse(r.stdout.trim().split("\n").pop()!);
      if (origin === "worktree") return;
      expect([port, origin, exported]).toEqual([13334, "default", "13334"]);
    });
  });
});
