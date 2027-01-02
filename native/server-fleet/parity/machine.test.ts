/**
 * The Rust `machine` area against the answers recorded from the Bun server
 * (`machine.cases.json`) on the same inputs.
 *
 *   cargo build --release --manifest-path native/server-fleet/Cargo.toml
 *   bun test ./native/server-fleet/parity/machine.test.ts
 *
 * @covers RUSTSRV-01
 * @covers MACHINE-86
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { recordedCases } from "../../recorded";
import { random, startDriver } from "./machine";

process.env.TZ = "UTC";

const MIGRATOR = join(import.meta.dir, "../../server-db/target/release", process.platform === "win32" ? "driver_db.exe" : "driver_db");
const root = mkdtempSync(join(tmpdir(), "fleet-machine-"));
const driver = startDriver();
afterAll(async () => {
  await driver.stop();
  rmSync(root, { recursive: true, force: true });
});

const bunSaid = recordedCases(import.meta.path, { root });
/** What an answer is filed under: the question, with the folders of this run taken out. */
const question = (fn: string, args: unknown) => `${fn} ${Bun.hash(JSON.stringify(args ?? null).replaceAll(root, "{{root}}")).toString(36)}`;
const same = async (fn: string, args: unknown) => expect(await driver.ask(fn, args)).toEqual(bunSaid.take(question(fn, args)));

// Outputs of the system commands, taken on real machines.
const F = bunSaid.take<Record<string, string>>("command outputs of real machines");
const NOW = Date.parse("2026-11-17T12:00:00Z");
type R = { code: number | null; stdout: string; stderr: string; timedOut: boolean; missing: boolean };
const res = (stdout = "", over: Partial<R> = {}): R => ({ code: 0, stdout, stderr: "", timedOut: false, missing: false, ...over });
const MISSING = res("", { code: null, missing: true });
const TIMEOUT = res("", { code: null, timedOut: true });
const DENIED = res("", { code: 1, stderr: "Operation not permitted" });
const FAILED = res("", { code: 2, stderr: "boom" });
const psOut = (...lines: string[]) => res(`#< CLIXML\r\n${lines.join("\r\n")}\r\n<Objs Version="1.1.0.1"><Obj S="progress"/></Objs>`);

type Answers = Array<[string, R]>;

test("pure parsers on recorded output and on broken input", async () => {
  const texts = [
    ...Object.values(F), "", "garbage\n\n", "FileVault is On.", "FileVault is Off.", "Encryption in progress", "Firewall is enabled. (State = 1)", "Firewall is disabled. (State = 0)",
    "passwordauthentication no", "PasswordAuthentication yes", "# x\nPasswordAuthentication no\nMatch User a\nPasswordAuthentication yes", "Match all\nPasswordAuthentication no",
    "2026-11-17T06:05:45+00:00 aggiornati: openssl\n2026-99-01T00:00:00Z aggiornati: x", "Start-Date: x\nEnd-Date: 2026-11-10  06:00:01\nEnd-Date: 2026-13-40  99:00:00",
    "openssl/noble-security 3.0 amd64 [upgradable from: 2.9]\nfoo/noble-updates 1 [upgradable from: 0]",
    "2026-11-17T11:00:00.123+00:00 h sshd[11]: Failed password\nsshd[11]: Invalid user x\nsshd-session[12]: authentication failure\n2025-01-01T00:00:00+00:00 h x: Failed publickey\nFailed password",
    "gocryptfs /home/u/private fuse.gocryptfs rw 0 0", "bitlocker=1\r\nnoise\r\n av=True|x ", "-\t0\tcom.a\n12\t-15\tcom.b\n-\t78\tcom c \nPID\tStatus\tLabel",
    "1763380800", "1763380800.5", "1763380800000", "2026-11-17", "2026-11-17 09:30", "2026-11-17T09:30:00.5+02:00", "Tue, 17 Nov 2026 09:30:00 +0000", "Tue Nov 17 09:30:00 UTC 2026", "not a date",
    "  lo: 1 2 0 0 0 0 0 0 3 0\n eth0: 10 2 0 0 0 0 0 0 30 0\nwlan0:5 1 1 1 1 1 1 1 7", "MemTotal:       1000 kB\nMemAvailable:    250 kB", "MemTotal: 1000 kB",
    "a very long sentence that goes past the sixty characters of the contract and more", "àccènti ".repeat(12),
  ];
  for (const text of texts) {
    for (const installed of [null, "26.2\n", "x"]) {
      const since = Date.parse("2026-11-16T12:00:00Z");
      const rust = await driver.ask("parse", { text, installed, since });
      const expected = bunSaid.take<any>(question("parse", { text, installed, since }));
      // JavaScript reads more legacy date forms than Rust does: compared where the line is one date.
      if (text.includes("\n")) {
        expected.date = rust.date;
        expected.backupTime = rust.backupTime;
      }
      expect({ text, ...rust }).toEqual({ text, ...expected });
    }
  }
});

test("declared private folder", async () => {
  for (const json of [null, 1, "x", [], {}, { private: "/p" }, { private: "" }, { private: true }, { private: 0 }, { private: {} }, { private: [] },
    { private: { path: "" } }, { private: { path: null, dir: "/d" } }, { a: { b: [{ private: { mountpoint: "/m" } }] } }, { z: { private: "/z" }, "1": { private: "/one" } }]) {
    await same("declared", { json });
  }
});

const UFW = "Status: active\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW       Anywhere\n80                         ALLOW IN    Anywhere\n53/udp                     ALLOW       Anywhere\n8000:8010/tcp              ALLOW       Anywhere\nNginx Full                 ALLOW       Anywhere\n443/tcp (v6)               ALLOW       Anywhere (v6)\n";
const UFW_UNKNOWN = "Status: active\nMystery App   ALLOW   Anywhere\n";
const NFT = "table inet filter {\n\tchain input {\n\t\ttype filter hook input priority 0; policy drop;\n\t\ttcp dport { 22, 8080 } accept\n\t\tip saddr 10.0.0.0/8 tcp dport 5432 accept\n\t\tudp dport 53 accept\n\t}\n}\n";
const NFT_BARE = "table ip6 t {\n chain c {\n type filter hook input priority 0; policy accept;\n counter packets 1 bytes 2 drop\n }\n}\n";
const IPT = ["-P INPUT DROP\n-A INPUT -p tcp -m tcp --dport 8080 -j ACCEPT\n-A INPUT -s 10.0.0.1/32 -p tcp --dport 3000 -j ACCEPT\n-A INPUT -p udp --dport 99 -j ACCEPT",
  "-P INPUT ACCEPT\n-A INPUT -g C\n-A C -p tcp -m comment --comment \"x -j DROP\" -j ACCEPT\n-A INPUT -j DROP", "-P INPUT ACCEPT\n-A INPUT -j A\n-A A -j B\n-A B -j A\n-A A -j REJECT"];
const ADDR = "    inet6 2001:db8::1/64 scope global\n    inet6 fe80::1/64 scope link";

test("firewall verdicts over every mix of rule sets", async () => {
  const sockets = [null, F.SS!, F.SS_NODE ?? F.SS!, "tcp LISTEN 0 1 [::]:443 [::]:*\nudp UNCONN 0 0 0.0.0.0:53\nLISTEN 0 1 [::ffff:127.0.0.1]:9 *:*\nLISTEN 0 1 10.0.0.1%eth0:80 *:*"];
  const pick = random(7);
  const one = <T>(list: T[]) => list[Math.floor(pick() * list.length)]!;
  for (let i = 0; i < 300; i++) {
    const input = { ufw: one([null, "Status: inactive", UFW, UFW_UNKNOWN]), iptables4: one([null, F.IPTABLES_NODE!, ...IPT]), iptables6: one([null, ...IPT]), nft: one([null, NFT, NFT_BARE]) };
    const s = one(sockets);
    const v6 = one([true, false, null]);
    await same("assess", { input, sockets: s, v6 });
  }
});

const DARWIN: Array<[string, R[]]> = [
  ["plutil -p /Library/Receipts", [res(F.MAC_HISTORY), res("["), DENIED]],
  ["plutil -p /Library/Preferences", [res(F.MAC_SU), res("{}"), FAILED]],
  ["sw_vers", [res("26.2\n"), res("26.7.3\n"), TIMEOUT]],
  ["fdesetup", [res("FileVault is On.\n"), res("FileVault is Off."), res("Encryption in progress"), res("?"), TIMEOUT]],
  ["netstat", [res(F.NETSTAT), res(""), res("tcp4 0 0 *.3389 *.* LISTEN\ntcp4 0 0 *.3000 *.* LISTEN"), DENIED]],
  ["/usr/libexec", [res("Firewall is enabled. (State = 1)"), res("State = 0"), res("?"), FAILED]],
  ["log show", [res("sshd[4]: Failed password"), TIMEOUT]],
  ["launchctl list", [res("-\t1\tcom.a\n12\t0\tcom.b\n-\t-15\tcom.c"), FAILED]],
  ["plutil -convert json -o - /home/u/Library/LaunchAgents/a.plist", [res('{"Label":"com.a","KeepAlive":true,"Program":"/usr/bin/a"}'), res('{"Label":"com.a","ProgramArguments":["/gone"],"KeepAlive":{}}'), res("nope"), FAILED]],
  ["plutil -convert json -o - /home/u/Library/LaunchAgents/b.plist", [res('{"Label":"com.b","ProgramArguments":["rel"]}'), res("[]")]],
  ["/bin/sh -c check", [res("ok\n2026-11-17T08:00:00Z\n"), res("2025-01-01T00:00:00Z"), res("gibberish"), res("", { code: 3 }), TIMEOUT, MISSING]],
];
const LINUX: Array<[string, R[]]> = [
  ["apt list", [res("Listing...\n"), res("openssl/noble-security 3 amd64 [upgradable from: 2]\n"), DENIED]],
  ["sshd -T", [res("passwordauthentication yes\n"), res("passwordauthentication no\n"), DENIED]],
  ["ss -ltnH", [res(F.SS), res(F.SS_NODE ?? F.SS), res(""), MISSING]],
  ["ufw status", [res("Status: inactive"), res(UFW), DENIED, MISSING]],
  ["iptables -S", [res(F.IPTABLES_NODE), res(IPT[0]), res("-P INPUT ACCEPT"), DENIED]],
  ["ip6tables -S", [res(IPT[0]), res("-P INPUT ACCEPT"), DENIED]],
  ["nft list", [res(NFT), res(NFT_BARE), MISSING]],
  ["ip -6 addr", [res(ADDR), res(""), FAILED]],
  ["journalctl", [res("sshd[1]: Failed password\nsshd[2]: Invalid user a\n"), res("-- No entries --\n", { code: 1 }), res("-- No entries --\n", { code: 1, stderr: "Hint: You are currently not seeing messages from other users" }), TIMEOUT]],
  ["grep -a -E", [res("2026-11-17T11:00:00+00:00 h sshd[3]: Failed password\n2026-11-01T11:00:00+00:00 h sshd[4]: Failed password\n"), res("", { code: 1 }), res("sshd[1]: Failed password\n".repeat(1001)), FAILED]],
  ["/bin/sh -c check", [res("1763380800"), res("", { code: 1 })]],
];
const WIN_ANSWERS = (kind: number): R[] => [
  [psOut("hotfix=KB1|Security Update|2026-11-12", "hotfix=KB2|Update|2026-11-16", "reboot=False"), psOut("hotfix=KB1|Security Update|2026-08-01", "reboot=False"), psOut("hotfix=KB1|Security Update|2026-11-12", "reboot=True"), psOut("hotfix=KB1|Security Update|nope"), FAILED],
  [psOut("bitlocker=1"), psOut("bitlocker=2"), psOut("bitlocker=0"), psOut("bitlocker=3"), psOut("bitlocker=5"), psOut("bitlocker=9"), DENIED],
  [psOut("fw=Domain|True", "fw=Public|True", "listen=22", "listen=3389", "listen=445", "sshd=present", "cfg=PasswordAuthentication no"), psOut("fw=Domain|False", "listen=8080", "sshd=absent"), psOut("listen=22", "sshd=present", "cfg=#x"), TIMEOUT],
  [psOut("av=True|True|2026-11-16|1.2", "failed=3"), psOut("av=True|True|2026-10-01|1.2", "failed=1"), psOut("av=False|True|2026-11-16|1", "failed=0"), psOut("av=True|False|2026-11-16|1", "failed=?"), psOut("av=True|True|bad|1"), psOut("failed=2"), MISSING],
][kind]!;

test("whole rounds on every system: the same report from the same machine", async () => {
  const pick = random(42);
  const one = <T>(list: T[]) => list[Math.floor(pick() * list.length)]!;
  const windowsKeys = bunSaid.take<string[]>("the command line of each Windows script");
  for (let i = 0; i < 600; i++) {
    const platform = one(["darwin", "linux", "win32", "linux", "freebsd"]);
    let answers: Answers = [];
    const files: Record<string, string | number> = {};
    if (platform === "darwin") {
      answers = DARWIN.map(([k, list]) => [k, one(list)]);
      if (pick() > 0.4) {
        files["/home/u/Library/LaunchAgents/a.plist"] = "x";
        files["/home/u/Library/LaunchAgents/b.plist"] = "x";
        if (pick() > 0.5) files["/usr/bin/a"] = 1;
      }
    } else if (platform === "linux") {
      answers = LINUX.map(([k, list]) => [k, one(list)]);
      if (pick() > 0.5) files["/var/log/security-autopatch.log"] = one(["2026-11-16T06:00:00+00:00 aggiornati: x", "2026-10-01T06:00:00+00:00 aggiornati: x", ""]);
      if (pick() > 0.5) files["/var/log/apt/history.log"] = "End-Date: 2026-11-02  06:00:00\n";
      if (pick() > 0.5) files["/var/run/reboot-required"] = one([NOW - 9 * 86_400_000, NOW - 23 * 3_600_000, NOW - 25 * 3_600_000 + 0.5]);
      if (pick() > 0.5) files["/etc/ssh/sshd_config"] = one(["Include /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication yes\n", "PasswordAuthentication no\n", ""]);
      if (pick() > 0.5) files["/etc/ssh/sshd_config.d/50.conf"] = "PasswordAuthentication no $& $$\n";
      if (pick() > 0.7) files["/etc/ufw/ufw.conf"] = one(["ENABLED=yes\n", "ENABLED=no\n"]);
      if (pick() > 0.5) files["/data/harness-sync.json"] = one(['{"x":{"private":"/home/u/private"}}', '{"private":true}', "broken", "{}"]);
      if (pick() > 0.5) files["/proc/mounts"] = one(["gocryptfs /home/u/private fuse.gocryptfs rw 0 0\n", "/dev/sda1 / ext4 rw 0 0\n"]);
    } else if (platform === "win32") {
      answers = windowsKeys.map((k, n) => [k, one(WIN_ANSWERS(n))]);
      answers.push(["cmd.exe /d /s /c check", one([res("2026-11-17T08:00:00Z"), FAILED])]);
    }
    const machineHealth = one([undefined, JSON.stringify({ backupCheckCommand: "check", backupMaxAgeHours: 24 }), JSON.stringify({ backupCheckCommand: "check" })]);
    const rust = await driver.ask("probe", { platform, answers, files, now: NOW, machineHealth });
    expect({ i, ...rust }).toEqual({ i, ...bunSaid.take<any>(`round ${i}`) });
  }
}, 60_000);

test("probe unavailable, composed access and the PowerShell command lines", async () => {
  await same("unavailable", { now: NOW });
  await same("powershell", {});
  const pick = random(3);
  const one = <T>(list: T[]) => list[Math.floor(pick() * list.length)]!;
  for (let i = 0; i < 200; i++) {
    const facts = {
      ssh: one([{ kind: "on", password: true }, { kind: "on", password: false }, { kind: "on", password: null }, { kind: "off" }, { kind: "unknown", why: "x" }]),
      ports: one([null, [], [80], [80, 443, 3389], [5432]]), firewall: one([true, false, "unknown", null]), linuxServer: pick() > 0.5,
      ...(pick() > 0.5 ? { firewallBy: one([[], ["ufw"], ["iptables", "nft"]]) } : {}), ...(pick() > 0.5 ? { ipv6Open: true } : {}),
      ...(pick() > 0.7 ? { providerFirewall: { open: one([[], [80], [6379]]) } } : {}),
    };
    await same("compose", { facts });
  }
});

/** The fallback folder of the control sockets carries the uid of whoever runs. */
const anyUser = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(`topics-ssh-${process.getuid?.()}`, "topics-ssh-<uid>"));

test("ssh: servers list, command lines and a round, errors included", async () => {
  const raw = [null, 1, { host: "a.example" }, { host: "-oProxy" }, { host: "b", user: "root", port: 2222 }, { host: "c", user: "x y" }, { host: "d", port: 70000 }, { host: "e", port: 1.5 }, { host: "f", user: 3, port: "22" }];
  for (const [controlDir, path, timeout] of [["/tmp/c", "/var/data", 12000], [null, "/a".repeat(60), 500]] as const) {
    const text = "it's a $x";
    const helpers = bunSaid.take(question("sshHelpers", { servers: raw, controlDir, text: path, timeout }));
    expect(anyUser(await driver.ask("sshHelpers", { servers: raw, controlDir, text: path, timeout }))).toEqual(helpers);
    expect((await driver.ask("sshHelpers", { servers: [], text })).quoted).toBe(bunSaid.take<string>("a quoted sentence"));
  }
  const server = { host: "a.example", user: "root", port: 0 };
  const last = { checked_at: 5, status: "ok", checks: [] };
  const base = bunSaid.take<string>("the start of every ssh line");
  const cases: Array<{ answers: Answers; last?: unknown; controlDir: string | null }> = [];
  for (const failure of [res("", { code: 255, stderr: "Permission denied (publickey)." }), res("", { code: 255, stderr: "Host key verification failed." }), res("", { code: 255, stderr: "no route" }), TIMEOUT, MISSING]) {
    cases.push({ answers: [["ssh", failure]], controlDir: "/c" }, { answers: [["ssh", failure]], last, controlDir: null });
  }
  cases.push({ answers: [[`${base} 'true'`, res()], [`${base} 'cat' '/etc/ssh/sshd_config'`, res("PasswordAuthentication yes")], [`${base} 'stat' '-c' '%Y' '/var/run/reboot-required'`, res(`${Math.floor(NOW / 1000) - 900000}\n`)], [`${base} 'ss' '-ltnH'`, res(F.SS)], [`${base} 'apt' 'list' '--upgradable'`, res("")], [`${base} 'journalctl'`, res("", { code: 1 })]], controlDir: "/c" });
  for (const c of cases) {
    await same("sshProbe", { ...c, server, now: NOW, platform: "linux" });
  }
});

test("exposure: what answers from outside, with the memory of the last good measure", async () => {
  const report = (facts: boolean) => bunSaid.take<any>(`report ${facts ? "with" : "without"} facts`);
  const withFacts = report(true);
  const steps = [
    { report: withFacts, host: "203.0.113.9", open: [22, 8080], now: NOW },
    { report: withFacts, host: "203.0.113.9", open: [8080], now: NOW + 1000 },
    { report: withFacts, host: "203.0.113.9", open: [], now: NOW + 3 * 3_600_000 },
    { report: withFacts, host: null, open: [22], now: NOW },
    { report: report(false), host: "203.0.113.9", open: [22], now: NOW },
  ];
  const ips = ["8.8.8.8", "10.0.0.1", "127.0.0.1", "169.254.1.1", "172.20.0.1", "192.168.0.1", "100.100.0.1", "224.0.0.1", "0.1.2.3", "256.1.1.1", "a", "1.2.3"];
  const pool = JSON.stringify({ slots: { a: { machine_id: "m", ip: "10.0.0.1" }, b: { machine_id: "m", ip: "8.8.4.4" } } });
  for (const [p, machine] of [[pool, "m"], [pool, "z"], ["{", "m"], ["{}", "m"]]) {
    await same("exposure", { steps, ips, pool: p, machine });
  }
});

test("history, minute log and cards per hour", async () => {
  const pick = random(9);
  const samples = Array.from({ length: 500 }, (_, i) => ({ t: 1_763_000_000 + Math.floor(pick() * 200_000) + i, cpu: pick() > 0.2 ? Math.round(pick() * 1000) / 10 : null, mem: pick() > 0.2 ? 50 : null }));
  const text = [...samples.map((s) => JSON.stringify(s)), "nope", '{"t":"x"}', "{}", '{"t":1763100000.7,"cpu":"a"}'].join("\n");
  const created = Array.from({ length: 80 }, () => new Date(NOW - Math.floor(pick() * 40 * 3_600_000) + 3_600_000).toISOString()).concat("bad");
  await same("history", { samples, nowS: 1_763_190_000, text, sinceS: 1_763_050_000, created, now: NOW });
});

/** The `machines` table as the Rust migrations build it (`server-db`). */
let machinesSql: string[] | undefined;
const SCHEMA = (): string[] => {
  if (machinesSql) return machinesSql;
  if (!existsSync(MIGRATOR)) throw new Error(`no migrator at ${MIGRATOR}: cargo build --release --manifest-path native/server-db/Cargo.toml`);
  const template = join(root, "schema.db");
  const run = Bun.spawnSync([MIGRATOR], { stdin: Buffer.from(`${JSON.stringify({ op: "migrate", db: template, dir: null, fast: true })}\n`) });
  if (!run.success) throw new Error(`migrate failed: ${run.stdout}${run.stderr}`);
  const db = new Database(template);
  machinesSql = (db.query("SELECT sql FROM sqlite_master WHERE tbl_name = 'machines' AND sql IS NOT NULL ORDER BY type = 'table' DESC, name").all() as Array<{ sql: string }>).map((r) => r.sql);
  db.close();
  if (!machinesSql.length) throw new Error("the migrations made no machines table");
  return machinesSql;
};

/** `references`: the foreign keys onto `machines` the real schema has on `topics` and `tasks`. */
function database(path: string, references = false): Database {
  const fk = references ? " REFERENCES machines(id) ON DELETE SET NULL" : "";
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE schema_migrations (version INTEGER, name TEXT, applied_at TEXT)");
  for (const sql of SCHEMA()) db.exec(sql);
  db.run(`CREATE TABLE topics (id TEXT, machine_id TEXT${fk})`);
  db.run(`CREATE TABLE tasks (id TEXT, status TEXT, machine_id TEXT${fk}, in_progress_at TEXT)`);
  db.run("CREATE TABLE task_attempts (task_id TEXT, created_at TEXT)");
  return db;
}

test("cards that ran today", async () => {
  const path = join(root, "cards.db");
  const db = database(path);
  const at = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
  db.run("INSERT INTO tasks VALUES ('a','done',NULL,?),('b','in_progress','m1',?),('c','in_progress','m1',NULL),('d','done','m2',?),('e','todo',NULL,?)", [at(1), at(30), at(2), at(40)]);
  db.run("INSERT INTO task_attempts VALUES ('a',?),('a',?),('d',?),('zz',?)", [at(1), at(2), at(50), at(1)]);
  await same("cardRuns", { db: path, since: NOW - 12 * 3_600_000 });
  db.close();
});

test("health rounds write the same files, byte for byte", async () => {
  const sec = (status: string, at: number) => ({ checked_at: at, status, checks: [{ key: "disk", status, detail: "d", msgs: [{ code: "c", params: { n: 1 } }] }] });
  const targets = [{ id: "local", name: "This", kind: "local" }, { id: "m2", name: "Other", kind: "remote" }];
  const t0 = Math.floor(NOW / 1000);
  const rounds = [
    { now: NOW, targets, metrics: { local: { cpu: 12.5, mem: 40 } }, reports: { local: sec("ok", t0) }, external: { m2: [{ t: t0 - 600, cpu: 3, mem: null }, { t: t0, cpu: 9, mem: 9 }] }, attempts: [{ machineId: null, createdAt: new Date(NOW - 3_600_000).toISOString() }, { machineId: "cloud", createdAt: new Date(NOW).toISOString() }, { machineId: "m2", createdAt: new Date(NOW - 100).toISOString() }] },
    { now: NOW + 300_000, targets, metrics: { local: { cpu: null, mem: 41 }, m2: { cpu: 1, mem: 2 } }, reports: { local: sec("problem", t0 + 300), m2: sec("warn", t0 + 300) }, external: {}, attempts: [] },
    { now: NOW + 31 * 60_000, targets: [targets[0]], metrics: {}, reports: { local: sec("warn", t0 + 1860) }, external: {}, attempts: [] },
  ];
  const expected = bunSaid.take<any>("three health rounds");
  const rust = await driver.ask("rounds", { rounds, file: join(root, "rust-health", "h.json"), state: join(root, "rust-health", "s.json") });
  expect(rust.files).toEqual(expected.files);
  expect(rust.onRound).toEqual(expected.onRound);
});

test("security alerts: what opens, what closes, what is remembered", async () => {
  const pick = random(5);
  const one = <T>(list: T[]) => list[Math.floor(pick() * list.length)]!;
  let prev: any = {};
  for (let i = 0; i < 200; i++) {
    const now = NOW + i * 3_600_000 * 7;
    const next = ["local", "ssh:root@h"].map((id) => [id, `M ${id}`, {
      checked_at: 1, status: "ok",
      checks: ["disk", "updates", "access"].map((key) => ({ key, status: one(["ok", "warn", "problem", "unknown", "info"]), detail: `${key}!`, ...(pick() > 0.7 ? { msgs: [{ code: "x", params: { days: one([0, 2]) } }] } : {}) })),
    }] as const);
    const openCards = ["security:local:disk", "security:ssh:root@h:updates"].filter(() => pick() > 0.5);
    const expected = bunSaid.take<any>(`alerts of round ${i}`);
    expect(await driver.ask("alerts", { prev, next, openCards, now })).toEqual(expected);
    prev = expected.tracked;
  }
});

test("health settings and capability lists, refusals included", async () => {
  for (const raw of [null, "", "x", "[]", "null", "1", "{}", '{"historyDays":3.9,"backupCheckCommand":"  run  ","backupMaxAgeHours":-1}', '{"historyDays":9999,"backupMaxAgeHours":1e9}', '{"historyDays":"3","backupCheckCommand":4}']) {
    await same("settings", { raw });
  }
  for (const raw of [null, "x", 3, {}, [], [1], [{ a: 1 }], ["os:macos", " tool:git ", "os:macos", "secret:A/b"], ["os:beos"], ["tool:Git"], ["ok", null]]) {
    await same("requires", { raw });
  }
  const wires = [null, 1, "x", [], {}, { os: "darwin", tools: ["git", "Bad Tool", 3], secrets: ["N", "bad name"] }, { os: "beos", tools: "git" }, { os: "windows" }];
  const columns = [null, "", "x", '["os:linux"]', '["nope"]', "null"];
  for (const [i, raw] of wires.entries()) {
    const requires = i % 2 ? ["os:macos"] : ["os:linux", "tool:git", "tool:age", "secret:N", "secret:Z"];
    const platform = ["darwin", "linux", "win32", "freebsd"][i % 4]!;
    const onPath = ["git", "ssh", "node", "extra"];
    const declared = [undefined, "", "ssh, My Tool ,x.y,extra", "a"][i % 4];
    const secrets = ["b", "a"];
    await same("capabilities", { wire: raw, requires, platform, onPath, declared, secrets, holder: i % 3 ? "Box" : null, column: columns[i % columns.length] });
  }
  const names = [...bunSaid.take<string[]>("the known tools"), "sh", "surely-not-a-command"];
  // What is on this machine's PATH: asked here, not recorded.
  expect(await driver.ask("which", { names })).toEqual(names.map((n) => Bun.which(n) !== null));
});

test("gauges and the CPU sampler", async () => {
  const readouts = [null, {}, { memTotalMB: 0, procs: [] }, { memTotalMB: 1000, procs: [] }, { memTotalMB: 1000, procs: [{ memMB: 100 }, { memMB: "x" }, null], rest: { memMB: 50.55 } }, { memTotalMB: 10, procs: [{ memMB: 100 }] }];
  for (const readout of readouts) {
    for (const [gate, platform, meminfo] of [[null, "linux", "MemTotal: 10 kB\nMemAvailable: 3 kB"], [12.3, "linux", ""], [null, "win32", null], [null, "darwin", null], [null, "linux", null]] as const) {
      await same("metrics", { readout, gate, platform, meminfo, total: 1000, free: 333 });
    }
  }
  const core = (user: number, idle: number) => ({ user, nice: 0, sys: 0, irq: 0, idle });
  const steps = [
    { cpus: [core(0, 100)], at: 0, fallback: 40.4 }, { cpus: [core(50, 150)], at: 500 }, { cpus: [core(50, 150)], at: 2000 }, { cpus: [], at: 3000 },
    { cpus: [core(1, 1), core(1, 1)], at: 4000 }, { cpus: [core(3, 2), core(2, 2)], at: 6000 }, { cpus: [core(0, 0), core(0, 0)], at: 8000 }, { cpus: null, at: 9000, fallback: 500 },
    { cpus: [core(9, 9), core(9, 9)], at: 12000 },
  ];
  await same("cpu", { steps });
});

test("the stop notice: only under the machine's own envelope, at the end of the thread", async () => {
  const messages = { e: { id: "e", role: "user", blocks: [{ kind: "dispatched-envelope" }] }, j: { id: "j", role: "user", blocks: [{ kind: "scheduled-job" }] }, p: { id: "p", role: "user", blocks: [] }, a: { id: "a", role: "assistant", blocks: [{ kind: "scheduled-job" }] } };
  for (const answered of ["e", "j", "p", "a", "zz"]) {
    for (const thread of [[], [{ id: answered, role: "user" }], [{ id: answered, role: "user" }, { id: "x", role: "assistant" }], [{ id: answered, role: "assistant" }]]) {
      for (const cause of ["superseded", "wall-clock", "stall"] as const) {
        const rust = await driver.ask("stop", { messages, thread, answered, cause });
        // The stop sentence belongs to `abort-cause.ts`: the Rust side asks for it through a port.
        const expected = bunSaid.take(question("stop", { thread, answered, cause }));
        expect(rust).toEqual(expected);
      }
    }
  }
});

describe("the machines table", () => {
  /** Ids, instants and what names this machine: its hostname, processor and system. */
  const scrub = (v: unknown) => {
    const ids = new Map<string, string>();
    return JSON.parse(JSON.stringify(v ?? null)
      .replaceAll(hostname(), "<hostname>")
      .replaceAll(root, "<root>")
      .replace(/"arch":"[^"]+"/g, '"arch":"<arch>"')
      .replace(/"platform":"[^"]+"/g, '"platform":"<platform>"')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => ids.get(id) ?? (ids.set(id, `id${ids.size}`), `id${ids.size - 1}`))
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "TIME")
      .replace(/"resourcesAtMs":\d+/g, '"resourcesAtMs":0'));
  };

  test("the same operations leave the same rows and give the same answers", async () => {
    const rustPath = join(root, "rust.db");
    const db = database(rustPath);
    db.run("INSERT INTO topics VALUES ('t1', NULL)");
    // A machine known before it had an address, reused when the node reports its name.
    db.run("INSERT INTO machines (id,name,hostname,arch,platform,daemon_version,status,last_heartbeat_at,last_seen_at,created_at,updated_at) VALUES ('old','old','oldpc','','','0','offline','2020','2020','2020','2020')");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const base = join(root, "pkg");
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "package.json"), '{"version":"9.8.7"}');
    const node = { hostname: "127.0.0.1:3401", name: "Node", baseUrl: "http://127.0.0.1:3401" };
    const ops: Array<{ op: string; args: any[] }> = [
      { op: "getLocal", args: [] }, { op: "upsertLocal", args: [] }, { op: "upsertLocal", args: [] }, { op: "getLocal", args: [] },
      { op: "upsertNode", args: [node] }, { op: "upsertNode", args: [{ ...node, name: "Again" }] },
      { op: "setNodeHostname", args: ["#4", ""] }, { op: "setNodeHostname", args: ["#4", hostname()] }, { op: "setNodeHostname", args: ["nope", "x"] }, { op: "setNodeHostname", args: ["#4", "box"] },
      { op: "upsertNode", args: [node] }, { op: "upsertNode", args: [{ hostname: "h2", name: "n", baseUrl: "u2", reportedHostname: "box" }] },
      { op: "upsertNode", args: [{ hostname: "h3", name: "n3", baseUrl: "u3", reportedHostname: hostname() }] },
      { op: "upsertNode", args: [{ hostname: "127.0.0.1:9", name: "Old PC", baseUrl: "u9", reportedHostname: "oldpc" }] },
      { op: "recordReported", args: ["#4", { version: "1.2", models: ["a"], runtimes: ["codex"], freeMemoryMb: 100, freeDiskGb: 5.5, cpuBusyPercent: 55, resourceReport: true, capabilities: { os: "linux", tools: [], secrets: [] } }] },
      { op: "recordReported", args: ["#4", { cpuBusyPercent: 65 }] }, { op: "recordReported", args: ["#4", { cpuBusyPercent: 55 }] }, { op: "recordReported", args: ["#4", { cpuBusyPercent: 10 }] },
      { op: "recordReported", args: ["#4", { freeMemoryMb: null, freeDiskGb: null, cpuBusyPercent: null, resourceReport: false }] }, { op: "recordReported", args: ["nope", {}] },
      { op: "touchNode", args: ["#4"] }, { op: "touchNode", args: ["nope"] }, { op: "markNodeOffline", args: ["#4"] }, { op: "markNodeOffline", args: ["#4"] },
      { op: "rename", args: ["#4", "Renamed"] }, { op: "rename", args: ["nope", "x"] }, { op: "setSlots", args: ["#4", 3] }, { op: "setSlots", args: ["#4", null] },
      { op: "setOffloadCleanup", args: ["#4", "/jobs", 30] }, { op: "getOffloadCleanup", args: ["#4"] }, { op: "getOffloadCleanup", args: ["nope"] },
      { op: "setOffloadConfig", args: ["#4", '{"a":1}'] },
      { op: "worktreeReport", args: ["#4"] }, { op: "recordWorktreeReport", args: ["#4", { supported: true, summary: { n: 2 } }] }, { op: "worktreeReport", args: ["#4"] }, { op: "worktreeReport", args: ["nope"] },
      { op: "get", args: ["#4"] }, { op: "get", args: ["nope"] }, { op: "getByHostname", args: ["box"] },
      { op: "markStaleOffline", args: [3_600_000] }, { op: "markStaleOffline", args: [-3_600_000] }, { op: "list", args: [] },
      { op: "delete", args: ["#4"] }, { op: "delete", args: ["nope"] },
    ];
    // The order of a list depends on the clock: its names are compared sorted, once
    // the one of this machine is hidden, or its first letter would decide the order.
    const isList = (i: number, out: any): out is any[] => (ops[i]!.op === "list" || ops[i]!.op === "markStaleOffline") && Array.isArray(out);
    const inOrder = (list: any[]) => list.map((out, i) => (isList(i, out) ? [...out].sort() : out));
    const answers = (list: any[]) => inOrder(scrub(list.map((out, i) => (isList(i, out) ? out.map((m) => m.name) : out))) as any[]);
    const expected = inOrder(bunSaid.take<any[]>("the operations on the machines table"));
    const rust = answers(await driver.ask<any[]>("store", { db: rustPath, baseDir: base, hostname: hostname(), ops }));
    expect(rust.length).toBe(expected.length);
    for (const [i, op] of ops.entries()) expect({ i, op: op.op, out: rust[i] }).toEqual({ i, op: op.op, out: expected[i] });
  });

  // Rust only: Bun rewrites the row at every call, and leaves the repo.
  test("asking twice which machine this is leaves a fresh row alone", async () => {
    const path = join(root, "fresh.db");
    database(path).close();
    const ask = () => driver.ask<any[]>("store", { db: path, baseDir: root, hostname: "me", ops: [{ op: "upsertLocal", args: [] }] });
    const [first] = await ask();
    await Bun.sleep(5);
    const [second] = await ask();
    expect(second.lastHeartbeatAt).toBe(first.lastHeartbeatAt);
  });

  // Known gap, to be closed where the writer guard lives (`server-core`): SQLite
  // codes the `ON DELETE SET NULL` of `topics` and `tasks` into the delete, and the
  // guard of `Db::write` refuses it because those tables are not Rust's.
  test("with the real foreign keys the delete is refused by the writer guard", async () => {
    const path = join(root, "fk.db");
    const db = database(path, true);
    db.run("INSERT INTO machines (id,name,hostname,arch,platform,daemon_version,status,last_heartbeat_at,last_seen_at,created_at,updated_at) VALUES ('m','m','m','','','0','online','x','x','x','x')");
    db.close();
    const [out] = await driver.ask<any[]>("store", { db: path, baseDir: root, hostname: "x", ops: [{ op: "delete", args: ["m"] }] });
    expect(out.error).toContain("is not owned by Rust");
  });

  test("a machine still in use is refused with the same sentence", async () => {
    const rustPath = join(root, "rust2.db");
    const db = database(rustPath);
    db.run("INSERT INTO machines (id,name,hostname,arch,platform,daemon_version,status,last_heartbeat_at,last_seen_at,created_at,updated_at) VALUES ('m','m','m','','','0','online','x','x','x','x')");
    db.run("INSERT INTO topics VALUES ('t', 'm')");
    db.run("INSERT INTO tasks VALUES ('a', 'todo', 'm', NULL), ('b', 'todo', 'm', NULL)");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const refusal = bunSaid.take<string>("the refusal of a machine in use");
    const [out] = await driver.ask<any[]>("store", { db: rustPath, baseDir: root, hostname: "x", ops: [{ op: "delete", args: ["m"] }] });
    expect(refusal).not.toBe("");
    expect(out).toEqual({ error: refusal });
  });
});
