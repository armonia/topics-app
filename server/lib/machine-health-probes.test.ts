/**
 * The services and backup checks of the machine health verdict.
 *
 * @covers MACHINE-80
 */
import { describe, expect, test } from "bun:test";
import { probeMachineSecurity, type ProbeEnv, type RunResult } from "./machine-security";
import { MACHINE_HEALTH_OFF, type MachineHealthSettings } from "./machine-health-settings";
import { agentFromPlist, backupVerdict, BACKUP_TIMEOUT_MS, parseBackupTime, parseLaunchctlList, servicesFindings } from "./machine-health-probes";
import { cleanMachines } from "../routes/machine-health";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const MISSING: RunResult = { code: null, stdout: "", stderr: "", timedOut: false, missing: true };
const res = (stdout: string, code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false, missing: false });
const HOME = "/home/someone";
const AGENTS = `${HOME}/Library/LaunchAgents`;

function envOf(platform: NodeJS.Platform, answers: Record<string, RunResult>, opts: { files?: Record<string, string | number>; settings?: Partial<MachineHealthSettings>; calls?: Array<{ argv: string[]; timeoutMs?: number }> } = {}): ProbeEnv {
  const files = opts.files ?? {};
  return {
    platform,
    now: () => NOW,
    appDataDir: "/data",
    homeDir: HOME,
    machineHealth: { ...MACHINE_HEALTH_OFF, ...opts.settings },
    run: async (argv, timeoutMs) => {
      opts.calls?.push({ argv, timeoutMs });
      const hit = Object.entries(answers).find(([k]) => argv.join(" ").startsWith(k));
      return hit ? hit[1] : MISSING;
    },
    readFile: async (p) => (typeof files[p] === "string" ? (files[p] as string) : null),
    listDir: async (p) => {
      const names = Object.keys(files).filter((f) => f.startsWith(`${p}/`)).map((f) => f.slice(p.length + 1));
      return names.length ? names : null;
    },
    mtimeMs: async (p) => (typeof files[p] === "number" ? (files[p] as number) : null),
  };
}

const LIST = [
  "PID\tStatus\tLabel",
  "-\t78\tcom.example.looping",
  "512\t0\tcom.example.healthy",
  "-\t-15\tcom.example.stopped",
  "-\t1\tcom.example.oneshot",
  "-\t0\tcom.example.gone",
].join("\n");
const plist = (label: string, program: string, keepAlive: unknown = true) => res(JSON.stringify({ Label: label, ProgramArguments: [program, "--flag"], KeepAlive: keepAlive }));

describe("services: user agents in a crash loop", () => {
  test("launchctl list rows", () => {
    expect(parseLaunchctlList(LIST)).toEqual([
      { pid: null, status: 78, label: "com.example.looping" },
      { pid: 512, status: 0, label: "com.example.healthy" },
      { pid: null, status: -15, label: "com.example.stopped" },
      { pid: null, status: 1, label: "com.example.oneshot" },
      { pid: null, status: 0, label: "com.example.gone" },
    ]);
  });

  test("kept alive and failing is a loop; stopped by SIGTERM or run once is not; a missing program is named", () => {
    const agents = [
      agentFromPlist({ Label: "com.example.looping", Program: "/opt/a", KeepAlive: { SuccessfulExit: false } })!,
      agentFromPlist({ Label: "com.example.healthy", ProgramArguments: ["/opt/b"], KeepAlive: true })!,
      agentFromPlist({ Label: "com.example.stopped", ProgramArguments: ["/opt/c"], KeepAlive: true })!,
      agentFromPlist({ Label: "com.example.oneshot", ProgramArguments: ["/opt/d"] })!,
      agentFromPlist({ Label: "com.example.gone", ProgramArguments: ["/opt/missing"] })!,
      agentFromPlist({ Label: "com.example.unloaded", ProgramArguments: ["/opt/missing"], KeepAlive: true })!,
    ];
    expect(servicesFindings(parseLaunchctlList(LIST), agents, (p) => p !== "/opt/missing")).toEqual({
      crashLoop: ["com.example.looping"], missing: ["com.example.gone"], loaded: 5,
    });
  });

  test("through the machine verdict on macOS: a crash loop is a warning", async () => {
    const env = envOf("darwin", {
      "launchctl list": res(LIST),
      [`plutil -convert json -o - ${AGENTS}/looping.plist`]: plist("com.example.looping", "/opt/a"),
      [`plutil -convert json -o - ${AGENTS}/healthy.plist`]: plist("com.example.healthy", "/opt/b"),
    }, { files: { [`${AGENTS}/looping.plist`]: "x", [`${AGENTS}/healthy.plist`]: "x", [`${AGENTS}/notes.txt`]: "x", "/opt/a": 1, "/opt/b": 1 } });
    const r = await probeMachineSecurity(env);
    const c = r.checks.find((x) => x.key === "services");
    expect(c).toMatchObject({ status: "warn", msgs: [{ code: "services.crashLoop", params: { n: 1, names: "com.example.looping" } }] });
    expect(r.status).not.toBe("ok");
  });

  test("running again for a while after one kill is not a loop; just restarted, or of unknown age, still is", async () => {
    const list = res(["PID\tStatus\tLabel", "700\t-9\tcom.example.settled", "701\t-9\tcom.example.fresh", "702\t1\tcom.example.unaged"].join("\n"));
    const names = ["settled", "fresh", "unaged"];
    const files = Object.fromEntries([...names.map((n) => [`${AGENTS}/${n}.plist`, "x"]), ["/opt/a", 1]]);
    const plists = Object.fromEntries(names.map((n) => [`plutil -convert json -o - ${AGENTS}/${n}.plist`, plist(`com.example.${n}`, "/opt/a")]));
    const r = await probeMachineSecurity(envOf("darwin", { "launchctl list": list, "ps -o pid=,etime= -p 700,701,702": res("  700 1-02:51:16\n  701    01:05\n"), ...plists }, { files }));
    expect(r.checks.find((x) => x.key === "services")).toMatchObject({ status: "warn", msgs: [{ code: "services.crashLoop", params: { n: 2, names: "com.example.fresh, com.example.unaged" } }] });
  });

  test("macOS with healthy agents is ok; launchctl not answering is unknown", async () => {
    const files = { [`${AGENTS}/healthy.plist`]: "x", "/opt/b": 1 };
    const ok = await probeMachineSecurity(envOf("darwin", { "launchctl list": res(LIST), [`plutil -convert json -o - ${AGENTS}/healthy.plist`]: plist("com.example.healthy", "/opt/b") }, { files }));
    expect(ok.checks.find((x) => x.key === "services")).toMatchObject({ status: "ok", msgs: [{ code: "services.ok", params: { n: 1 } }] });
    const silent = await probeMachineSecurity(envOf("darwin", {}, { files }));
    expect(silent.checks.find((x) => x.key === "services")?.status).toBe("unknown");
  });

  test("not on macOS there is no services check", async () => {
    const r = await probeMachineSecurity(envOf("linux", {}));
    expect(r.checks.find((x) => x.key === "services")).toBeUndefined();
  });
});

describe("backup", () => {
  test("times the command's output can name", () => {
    expect(parseBackupTime("1796644800")).toBe(1796644800_000);
    expect(parseBackupTime("1796644800000")).toBe(1796644800_000);
    expect(parseBackupTime("2026-12-07T10:00:00Z")).toBe(Date.parse("2026-12-07T10:00:00Z"));
    expect(parseBackupTime("all good")).toBeNull();
  });

  test("a failure, a hang or an old backup is a warning; a recent one is ok", () => {
    expect(backupVerdict(res("", 3), 0, NOW)).toMatchObject({ status: "warn", msgs: [{ code: "backup.failed", params: { code: 3 } }] });
    expect(backupVerdict({ ...res(""), code: null, timedOut: true }, 0, NOW)).toMatchObject({ status: "warn", msgs: [{ code: "backup.timeout" }] });
    expect(backupVerdict(res("listing\n2026-12-06T00:00:00Z\n"), 24, NOW)).toMatchObject({ status: "warn", msgs: [{ code: "backup.age", params: { hours: 36 } }] });
    expect(backupVerdict(res("2026-12-07T06:00:00Z"), 24, NOW)).toMatchObject({ status: "ok", msgs: [{ code: "backup.age", params: { hours: 6 } }] });
    expect(backupVerdict(res("done"), 24, NOW).status).toBe("unknown");
    expect(backupVerdict(res("done"), 0, NOW).status).toBe("ok");
  });

  test("through the machine verdict: the configured command runs in a shell with its deadline", async () => {
    const calls: Array<{ argv: string[]; timeoutMs?: number }> = [];
    const env = envOf("linux", { "/bin/sh -c check-backup": res("", 2) }, { settings: { backupCheckCommand: "check-backup" }, calls });
    const r = await probeMachineSecurity(env);
    expect(r.checks.find((x) => x.key === "backup")).toMatchObject({ status: "warn", msgs: [{ code: "backup.failed" }] });
    expect(calls.find((c) => c.argv[0] === "/bin/sh")?.timeoutMs).toBe(BACKUP_TIMEOUT_MS);
  });

  test("with no command configured nothing runs and there is no backup check", async () => {
    const calls: Array<{ argv: string[]; timeoutMs?: number }> = [];
    const r = await probeMachineSecurity(envOf("linux", {}, { calls }));
    expect(r.checks.find((x) => x.key === "backup")).toBeUndefined();
    expect(calls.some((c) => c.argv[0] === "/bin/sh")).toBe(false);
  });
});

test("the health route keeps the new checks for the client", () => {
  const machines = cleanMachines([{ id: "m1", name: "Mac", kind: "local", security: { checked_at: 1, status: "warn", checks: [
    { key: "pressure", status: "warn", detail: "x" }, { key: "services", status: "ok", detail: "y" }, { key: "backup", status: "warn", detail: "z" },
  ] } }]);
  expect(machines[0]!.security.checks.map((c) => c.key)).toEqual(["pressure", "services", "backup"]);
});
