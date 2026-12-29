/**
 * The off-disk copy of the daily snapshot, proved without a database.
 *
 * @covers DBMAINT-04
 *
 * The fake `Transfer` below stands in for `scp`: an upload (destination arg
 * holds a `:`) copies bytes into a temp dir acting as the remote host, a
 * download (source arg holds a `:`) copies them back out. Every red test is a
 * way a broken off-disk copy would pass for a good one:
 *  - the remote flips a byte: the read-back must see it, and no receipt stays;
 *  - scp itself fails: its stderr must surface, and no receipt stays;
 *  - the receipt covers another snapshot, the local file changed since the
 *    copy, the receipt is older than 2 days, or there is no receipt at all:
 *    `verifyOffsite` must refuse each of them;
 *  - the destination IS this machine (or a plain local path): no byte may
 *    move before the throw;
 *  - the host wakes late: the copy must wait for its ssh port (a fake `ssh` on
 *    PATH answers on the third try) before the first scp, and a host that never
 *    answers must fail by name with no byte moved.
 *
 * Each red test fails if its check is removed: the throw it expects comes
 * from exactly that check, and the good path beside it proves the test can
 * reach the check at all.
 *
 * The last group runs a fake `scp` as a real process: slow but within the time
 * its size allows, out of time, dropped once, dropped twice, host gone.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SSH_WAIT,
  RECEIPT_FILE,
  copyOffsite,
  loadOffsiteConfig,
  offsiteSlot,
  scpTransfer,
  askRemoteSize,
  sshAnswered,
  sshTarget,
  transferTimeoutMs,
  verifyOffsite,
  waitForSsh,
  type OffsiteConfig,
  type SshWait,
  type Transfer,
} from "../../scripts/backup-offsite";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A fresh scratch dir, removed after the file is over. */
function freshDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `topics-${label}-`));
  roots.push(dir);
  return dir;
}

const DEST = "backup@host.example.test:backups";
const cfg: OffsiteConfig = { dest: DEST };
const SNAPSHOT = "topics-2026-10-23.db.zst";
const SNAPSHOT_BYTES = Buffer.from(`fake-snapshot-${"x".repeat(1000)}`);
/** A host whose ssh port answers at once: the copy tests below are about the copy, not the wait. */
const UP: SshWait = { waitMs: 1_000, everyMs: 1, probe: () => 0 };

/** A backups dir holding one snapshot file. */
function backupsWithSnapshot(name: string = SNAPSHOT): string {
  const dir = freshDir("offsite-backups");
  writeFileSync(join(dir, name), SNAPSHOT_BYTES);
  return dir;
}

interface FakeRemote {
  transfer: Transfer;
  calls: string[][];
  corruptUpload: boolean;
  failWith: { status: number; stderr: string } | null;
}

/**
 * An `scp` stand-in: uploads land in a temp dir (the "remote host"),
 * downloads read them back out. The last two args decide the direction,
 * exactly as the copy code calls it.
 */
function fakeRemote(): FakeRemote {
  const dir = freshDir("offsite-remote");
  const fake: FakeRemote = {
    transfer: (args) => {
      fake.calls.push(args);
      if (fake.failWith) return { ...fake.failWith };
      const src = args[args.length - 2]!;
      const dest = args[args.length - 1]!;
      const slotOf = (remote: string) => remote.slice(remote.lastIndexOf("/") + 1);
      // By prefix, not by «:»: a Windows temp path has a colon too.
      if (dest.startsWith(DEST)) {
        const bytes = Buffer.from(readFileSync(src));
        if (fake.corruptUpload) bytes[0] = ~bytes[0] & 0xff;
        writeFileSync(join(dir, slotOf(dest)), bytes);
      } else if (src.startsWith(DEST)) {
        writeFileSync(dest, readFileSync(join(dir, slotOf(src))));
      } else {
        throw new Error("fake scp called with no remote side");
      }
      return { status: 0, stderr: "" };
    },
    calls: [],
    corruptUpload: false,
    failWith: null,
  };
  return fake;
}

describe("copyOffsite", () => {
  test("copies, reads back, and writes a receipt that verifies", () => {
    const dir = backupsWithSnapshot();
    const fake = fakeRemote();
    const now = new Date();
    const receipt = copyOffsite(dir, SNAPSHOT, cfg, now, fake.transfer, UP);
    expect(receipt).toEqual({
      name: SNAPSHOT,
      slot: offsiteSlot(now),
      bytes: SNAPSHOT_BYTES.length,
      sha256: receipt.sha256,
      at: now.toISOString(),
    });
    expect(receipt.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(readFileSync(join(dir, RECEIPT_FILE), "utf8"))).toEqual(receipt);
    expect(verifyOffsite(dir, SNAPSHOT, now)).toEqual(receipt);
  });

  test("a corrupted remote fails the read-back and leaves no receipt", () => {
    const dir = backupsWithSnapshot();
    const fake = fakeRemote();
    fake.corruptUpload = true;
    expect(() => copyOffsite(dir, SNAPSHOT, cfg, new Date(), fake.transfer, UP)).toThrow(/differs after read-back/);
    expect(existsSync(join(dir, RECEIPT_FILE))).toBe(false);
  });

  test("a failed scp surfaces its stderr and leaves no receipt", () => {
    const dir = backupsWithSnapshot();
    const fake = fakeRemote();
    fake.failWith = { status: 1, stderr: "unreachable" };
    expect(() => copyOffsite(dir, SNAPSHOT, cfg, new Date(), fake.transfer, UP)).toThrow(/unreachable/);
    expect(existsSync(join(dir, RECEIPT_FILE))).toBe(false);
  });

  test("an upload that fails after a good copy takes the old receipt with it", () => {
    const dir = backupsWithSnapshot();
    const fake = fakeRemote();
    copyOffsite(dir, SNAPSHOT, cfg, new Date(), fake.transfer, UP);
    expect(existsSync(join(dir, RECEIPT_FILE))).toBe(true);
    // The same slot is rewritten the next time its weekday comes round: if that upload dies
    // half way, the remote file is not what the old receipt says.
    fake.failWith = { status: 1, stderr: "connection lost" };
    expect(() => copyOffsite(dir, SNAPSHOT, cfg, new Date(), fake.transfer, UP)).toThrow(/connection lost/);
    expect(existsSync(join(dir, RECEIPT_FILE))).toBe(false);
  });

  test("a same-machine destination throws before any transfer", () => {
    for (const dest of ["backup@localhost:backups", "backup@127.0.0.1:backups", "backups/local-only"]) {
      const dir = backupsWithSnapshot();
      const fake = fakeRemote();
      expect(() => copyOffsite(dir, SNAPSHOT, { dest }, new Date(), fake.transfer, UP)).toThrow(/this machine/);
      expect(fake.calls).toEqual([]);
      expect(existsSync(join(dir, RECEIPT_FILE))).toBe(false);
    }
  });
});

describe("verifyOffsite", () => {
  test("a receipt for another snapshot does not verify", () => {
    const dir = backupsWithSnapshot();
    const fake = fakeRemote();
    copyOffsite(dir, SNAPSHOT, cfg, new Date(), fake.transfer, UP);
    const next = "topics-2026-10-24.db.zst";
    writeFileSync(join(dir, next), SNAPSHOT_BYTES);
    expect(() => verifyOffsite(dir, next)).toThrow(/another day/);
  });

  test("a snapshot modified after the copy does not verify", () => {
    const dir = backupsWithSnapshot();
    const fake = fakeRemote();
    copyOffsite(dir, SNAPSHOT, cfg, new Date(), fake.transfer, UP);
    writeFileSync(join(dir, SNAPSHOT), Buffer.concat([SNAPSHOT_BYTES, Buffer.from("late write")]));
    expect(() => verifyOffsite(dir, SNAPSHOT)).toThrow(/no longer matches/);
  });

  test("a receipt older than 2 days does not verify", () => {
    const dir = backupsWithSnapshot();
    const fake = fakeRemote();
    copyOffsite(dir, SNAPSHOT, cfg, new Date(Date.now() - 3 * 86_400_000), fake.transfer, UP);
    expect(() => verifyOffsite(dir, SNAPSHOT)).toThrow(/days old/);
  });

  test("a missing receipt names the config file", () => {
    const dir = freshDir("offsite-no-receipt");
    const home = freshDir("offsite-home-empty");
    expect(() => verifyOffsite(dir, SNAPSHOT, new Date(), home)).toThrow(/configure ~\/\.topics\/backup-offsite\.json/);
  });

  test("with the config in place, a missing receipt does not ask to configure it", () => {
    const home = freshDir("offsite-home-configured");
    mkdirSync(join(home, ".topics"));
    writeFileSync(join(home, ".topics", "backup-offsite.json"), JSON.stringify(cfg));
    let message = "";
    try {
      verifyOffsite(freshDir("offsite-no-receipt-again"), SNAPSHOT, new Date(), home);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("no off-disk copy");
    expect(message).not.toContain("configure");
  });
});

/**
 * A fake `ssh` script that behaves like the home Windows PC: it counts its
 * calls in a file, exits 255 before the `answerOn`-th call (a PC still booting
 * refuses the port), and from then on runs the remote command through a
 * cmd.exe-like shell that knows `exit 0` and `echo` but not `true` (exit 1,
 * as the real host does). Its `probe` spawns it by absolute path, because Bun's `spawnSync`
 * does not pick up a PATH changed at runtime.
 */
function fakeSsh(answerOn: number): { probe: SshWait["probe"]; argsFile: string; calls: () => number } {
  const dir = freshDir("offsite-ssh");
  const bin = join(dir, "ssh");
  const countFile = join(dir, "count");
  const argsFile = join(dir, "args");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `n=$(cat "${countFile}" 2>/dev/null || echo 0)`,
      "n=$((n + 1))",
      `echo "$n" > "${countFile}"`,
      `echo "$*" >> "${argsFile}"`,
      `if [ "$n" -lt ${answerOn} ]; then exit 255; fi`,
      // the remote command is the last argument; cmd.exe has no «true»
      "for last; do :; done",
      'case "$last" in "exit 0"|echo*) exit 0 ;; *) echo "\\"$last\\" is not recognised as a command" >&2; exit 1 ;; esac',
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return {
    probe: (args) => spawnSync(bin, args, { timeout: 5_000 }).status,
    argsFile,
    calls: () => (existsSync(countFile) ? Number(readFileSync(countFile, "utf8").trim()) : 0),
  };
}

describe("waitForSsh", () => {
  test("a host that answers on the third try is waited for, then copied", () => {
    const dir = backupsWithSnapshot();
    const fake = fakeRemote();
    const ssh = fakeSsh(3);
    // Count of ssh calls seen by each scp: both must be 3, so no scp left before the port answered.
    const seen: string[] = [];
    const transfer: Transfer = (args, timeoutMs) => {
      seen.push(String(ssh.calls()));
      return fake.transfer(args, timeoutMs);
    };
    const receipt = copyOffsite(dir, SNAPSHOT, cfg, new Date(), transfer, {
      ...DEFAULT_SSH_WAIT,
      probe: ssh.probe,
      waitMs: 5_000,
      everyMs: 5,
    });
    expect(ssh.calls()).toBe(3);
    expect(seen).toEqual(["3", "3"]);
    expect(fake.calls.length).toBe(2);
    expect(receipt.name).toBe(SNAPSHOT);
    const firstTry = readFileSync(ssh.argsFile, "utf8").split("\n")[0];
    expect(firstTry).toContain("ConnectTimeout=5");
    expect(firstTry).toContain("backup@host.example.test exit 0");
  });

  test("a host that never answers fails by name, and no byte moves", () => {
    const dir = backupsWithSnapshot();
    const fake = fakeRemote();
    const ssh = fakeSsh(Number.MAX_SAFE_INTEGER);
    let err: Error | null = null;
    try {
      copyOffsite(dir, SNAPSHOT, cfg, new Date(), fake.transfer, {
        ...DEFAULT_SSH_WAIT,
        probe: ssh.probe,
        waitMs: 600,
        everyMs: 5,
      });
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toMatch(/off-disk host backup@host\.example\.test does not answer ssh after 0\.6 s \(\d+ tries\)/);
    expect(ssh.calls()).toBeGreaterThanOrEqual(1);
    expect(fake.calls).toEqual([]);
    expect(existsSync(join(dir, RECEIPT_FILE))).toBe(false);
  });

  test("the default wait is 90 s, and the target is user@host", () => {
    expect(DEFAULT_SSH_WAIT.waitMs).toBe(90_000);
    expect(sshTarget("backup@host.example.test:E:/topics-backups")).toBe("backup@host.example.test");
    const ssh = fakeSsh(1);
    const tries = waitForSsh("backup@host.example.test:E:/topics-backups", {
      ...DEFAULT_SSH_WAIT,
      probe: ssh.probe,
      waitMs: 5_000,
      everyMs: 5,
    });
    expect(tries).toBe(1);
  });

  test("a live Windows host that rejects the command still counts as answering; a refused port does not", () => {
    expect(sshAnswered(0)).toBe(true);
    expect(sshAnswered(1)).toBe(true);
    expect(sshAnswered(255)).toBe(false);
    expect(sshAnswered(null)).toBe(false);
  });
});

/**
 * A fake `scp` run as a real process, so the timeout, the exit code and the
 * stderr are the ones the job sees. `plan[i]` says what call number i does.
 */
function fakeScp(plan: ("ok" | "drop" | "denied")[], delayMs = 0): { transfer: Transfer; calls: () => string[][] } {
  const dir = freshDir("offsite-scp");
  const script = join(dir, "scp.js");
  const log = join(dir, "calls");
  writeFileSync(
    script,
    `const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
fs.appendFileSync(log, JSON.stringify(args) + "\\n");
const step = ${JSON.stringify(plan)}[fs.readFileSync(log, "utf8").trim().split("\\n").length - 1] || "ok";
const [src, dest] = args.slice(-2);
const slot = (p) => path.join(${JSON.stringify(dir)}, p.slice(p.lastIndexOf("/") + 1));
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs});
if (step === "drop") { process.stderr.write("scp: Connection closed"); process.exit(255); }
if (step === "denied") { process.stderr.write("scp: Permission denied"); process.exit(1); }
if (dest.startsWith("backup@")) fs.copyFileSync(src, slot(dest));
else fs.copyFileSync(slot(src), dest);
`,
  );
  return {
    transfer: scpTransfer([process.execPath, script]),
    calls: () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]),
  };
}

describe("a copy of a snapshot that keeps growing", () => {
  const unknownSize = { remoteSize: () => null };

  test("the time granted follows the size, at 1 MB per second at the least", () => {
    expect(transferTimeoutMs(1_987_003_795)).toBeGreaterThanOrEqual(1_987_004);
    expect(transferTimeoutMs(1_000)).toBe(600_000);
  });

  test("a transfer slower than the floor succeeds when its size allows the time", () => {
    const dir = backupsWithSnapshot();
    const scp = fakeScp([], 1_500);
    // ~1 KB at 100 B/s asks for about 10 s, far over the 500 ms floor.
    copyOffsite(dir, SNAPSHOT, cfg, new Date(), scp.transfer, UP, {
      ...unknownSize,
      limits: { floorMs: 500, minBytesPerSec: 100 },
    });
    expect(verifyOffsite(dir, SNAPSHOT).name).toBe(SNAPSHOT);
    expect(scp.calls()[0]).toContain("ServerAliveInterval=15");
  }, 20_000);

  test("out of time: the cause says at how many bytes, with no second try", () => {
    const dir = backupsWithSnapshot();
    const scp = fakeScp([], 5_000);
    const options = { remoteSize: () => 512, limits: { floorMs: 1_000, minBytesPerSec: 1_000_000 } };
    expect(() => copyOffsite(dir, SNAPSHOT, cfg, new Date(), scp.transfer, UP, options)).toThrow(
      `timed out after 1 s at 512 of ${SNAPSHOT_BYTES.length} bytes`,
    );
    expect(() => verifyOffsite(dir, SNAPSHOT)).toThrow(/timed out after 1 s at 512/);
  }, 20_000);

  test("a connection dropped once is tried again and succeeds", () => {
    for (const plan of [["drop"], ["ok", "drop"]] as const) {
      const dir = backupsWithSnapshot();
      const scp = fakeScp([...plan]);
      copyOffsite(dir, SNAPSHOT, cfg, new Date(), scp.transfer, UP, unknownSize);
      expect(scp.calls().length).toBe(3);
      expect(verifyOffsite(dir, SNAPSHOT).name).toBe(SNAPSHOT);
    }
  });

  test("dropped twice is red, and the check reports that cause", () => {
    const dir = backupsWithSnapshot();
    const scp = fakeScp(["drop", "drop"]);
    expect(() => copyOffsite(dir, SNAPSHOT, cfg, new Date(), scp.transfer, UP, unknownSize)).toThrow(/dropped twice/);
    expect(scp.calls().length).toBe(2);
    expect(() => verifyOffsite(dir, SNAPSHOT)).toThrow(/dropped twice.*Connection closed/);
  });

  test("a host gone after the drop is reported as switched off", () => {
    const dir = backupsWithSnapshot();
    const scp = fakeScp(["drop"]);
    let probes = 0;
    const goesDown: SshWait = { waitMs: 20, everyMs: 1, probe: () => (probes++ === 0 ? 0 : 255) };
    expect(() => copyOffsite(dir, SNAPSHOT, cfg, new Date(), scp.transfer, goesDown, unknownSize)).toThrow(
      /stopped answering \(switched off/,
    );
    expect(scp.calls().length).toBe(1);
  });

  test("a refusal that is not a dropped line is not retried", () => {
    const dir = backupsWithSnapshot();
    const scp = fakeScp(["denied"]);
    expect(() => copyOffsite(dir, SNAPSHOT, cfg, new Date(), scp.transfer, UP, unknownSize)).toThrow(/Permission denied/);
    expect(scp.calls().length).toBe(1);
  });

  test("the size on the host is read from an sftp listing", () => {
    const script = join(freshDir("offsite-sftp"), "sftp.js");
    writeFileSync(
      script,
      `process.stdout.write('sftp> ls -ln "E:/b/x"\\n-rw-rw-rw-    1 0        0        1465802402 Dec 29 07:00 E:/b/x\\n');`,
    );
    expect(askRemoteSize([process.execPath, script])("backup@host.example.test", "E:/b/x")).toBe(1_465_802_402);
  });
});

describe("offsiteSlot", () => {
  test("seven consecutive local days give seven names, the eighth repeats", () => {
    const base = new Date(2026, 2, 2, 12, 0, 0);
    const names = Array.from({ length: 7 }, (_, i) => offsiteSlot(new Date(base.getFullYear(), base.getMonth(), base.getDate() + i)));
    expect(new Set(names).size).toBe(7);
    for (const n of names) expect(n).toMatch(/^topics-(sun|mon|tue|wed|thu|fri|sat)\.db\.zst$/);
    const weekLater = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 7);
    expect(offsiteSlot(weekLater)).toBe(names[0]);
  });
});

describe("loadOffsiteConfig", () => {
  const writeConfig = (home: string, body: string): string => {
    const dir = join(home, ".topics");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "backup-offsite.json");
    writeFileSync(path, body);
    return path;
  };

  test("a missing file means no destination, not an error", () => {
    expect(loadOffsiteConfig(freshDir("offsite-no-config"))).toBeNull();
  });

  test("a valid file parses, wake stays optional", () => {
    const home = freshDir("offsite-config");
    writeConfig(home, JSON.stringify({ dest: DEST, wake: "wake-command" }));
    expect(loadOffsiteConfig(home)).toEqual({ dest: DEST, wake: "wake-command" });
    const bare = freshDir("offsite-config-bare");
    writeConfig(bare, JSON.stringify({ dest: DEST }));
    expect(loadOffsiteConfig(bare)).toEqual({ dest: DEST });
  });

  test("malformed JSON or a missing dest throws", () => {
    const broken = freshDir("offsite-config-broken");
    writeConfig(broken, "{not json");
    expect(() => loadOffsiteConfig(broken)).toThrow(/not valid JSON/);
    for (const body of [`{}`, `{"dest":""}`, `{"dest":"   "}`]) {
      const home = freshDir("offsite-config-empty");
      writeConfig(home, body);
      expect(() => loadOffsiteConfig(home)).toThrow(/non-empty "dest"/);
    }
  });
});
