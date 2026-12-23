/**
 * THE TWO-SERVER BENCH FINDS A SERVER THAT MOVED OFF A SQUATTED PORT.
 *
 * `freePort()` releases the number it drew, and in a CI shard another test can
 * bind it before the server does. A foreign HTTP holder does not kill the
 * server: it moves to an ephemeral port and records it in its daemon state file.
 * Run 49932626908 lost `primary-role-two-servers-quiet-window` that way: server
 * A was up in 1.8 s on 33877 while the bench knocked on 38691 for 90 s and
 * reported "did not answer". Here the squatter is planted on purpose: a bench
 * that only probes the drawn port fails the boot below.
 *
 * The other listeners are off (port 0): they never move, so a drawn number
 * taken in the meantime kills the boot with EADDRINUSE (run 51225852680, on the
 * tunnel port), and nothing here talks to them.
 *
 * @covers MACHINE-01
 */
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { base, bootOnce, cleanupServers, makeServer } from "./primary-role-two-servers-support";
import { slackMs } from "../helpers/time-slack";

afterAll(cleanupServers);

/** The server is up in ~2 s on an idle box; the test's own timeout sits above this, so a bench that misses the server fails on the assertion, not on the runner's clock. */
const BOOT_DEADLINE_MS = slackMs(30_000);

test("a foreign HTTP server on the drawn port: the bench reaches the server where it really listens", async () => {
  const squatter = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("not topics", { status: 404 }) });
  try {
    const s = makeServer("moved");
    const drawn = squatter.port!;
    s.port = drawn;
    s.tunnelPort = s.tunnelHttpPort = s.modelProxyPort = 0;
    const bootError = await bootOnce(s, { deadlineMs: BOOT_DEADLINE_MS }).then(() => null, (err: Error) => err.message);
    const log = readFileSync(join(s.root, "server-1.log"), "utf8");
    // The scenario really happened: the server saw the squatter and moved.
    expect(log).toContain(`[Daemon] port ${drawn} is held by`);
    expect(bootError).toBeNull();
    expect(log).not.toMatch(/\[(Tunnel|ModelProxy)\]/);
    expect(s.port).not.toBe(drawn);
    expect((await fetch(`${base(s)}/api/system/status`)).status).toBe(200);
  } finally {
    squatter.stop(true);
  }
}, BOOT_DEADLINE_MS + 30_000);
