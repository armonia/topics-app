/**
 * On a Mac outside CI a WebKit records only when asked and only with the screen
 * unlocked (tests/e2e/helpers/recording.ts). The decision is tested as a pure
 * function, the wiring by handing the config the answer a parent process would:
 * no case here reads `ioreg`.
 *
 * @covers E2E-VIDEO-02
 */
import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync } from "fs";
import { resolve } from "path";
import { planRecording, recordingRequested, screenIsLocked, type RecordingFacts } from "../e2e/helpers/recording";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const mac: RecordingFacts = { platform: "darwin", ci: false, remoteBrowsers: false, requested: false, screenLocked: false };

describe("planRecording", () => {
  it("records nothing on the Mac unless asked, and then says nothing", () => {
    for (const screenLocked of [false, true]) {
      expect(planRecording({ ...mac, screenLocked })).toEqual({ record: false, keepAwake: false });
    }
  });

  it("records an asked run with the screen unlocked, holding the display awake", () => {
    expect(planRecording({ ...mac, requested: true })).toEqual({ record: true, keepAwake: true });
  });

  it("does not record behind a locked screen, and says why and where to film", () => {
    const plan = planRecording({ ...mac, requested: true, screenLocked: true });
    expect({ record: plan.record, keepAwake: plan.keepAwake }).toEqual({ record: false, keepAwake: false });
    expect(plan.notice).toContain("locked or off");
    expect(plan.notice).toContain("Linux node or in CI");
    expect(plan.notice).not.toContain("\n");
  });

  it("changes nothing in CI, off macOS or with the browsers on another machine", () => {
    const elsewhere: Partial<RecordingFacts>[] = [{ ci: true }, { platform: "linux" }, { platform: "win32" }, { remoteBrowsers: true }];
    for (const where of elsewhere) {
      for (const requested of [false, true]) {
        expect(planRecording({ ...mac, ...where, requested, screenLocked: true })).toEqual({ record: true, keepAwake: false });
      }
    }
  });
});

describe("what the decision reads", () => {
  it("takes the lock from the ioreg key, absent while unlocked", () => {
    const users = (entry: string) => `<key>IOConsoleUsers</key><array><dict>${entry}</dict></array>`;
    expect(screenIsLocked(users("<key>CGSSessionScreenIsLocked</key>\n\t\t\t<true/>"))).toBe(true);
    expect(screenIsLocked(users("<key>kCGSSessionOnConsoleKey</key>\n\t\t\t<true/>"))).toBe(false);
  });

  it("counts the three variables as asking for a recording", () => {
    for (const name of ["E2E_VIDEO", "E2E_EVIDENCE", "E2E_TRACE_SCREENCAST"]) {
      expect(recordingRequested({ [name]: "1" })).toBe(true);
    }
    expect(recordingRequested({ E2E_SHOT: "1", E2E_VIDEO: "0" })).toBe(false);
  });
});

type Recorded = { video: string[]; screenshots: boolean; filmedSpec: string; contextClip: boolean };

/** Imports the config in a fresh process, as a worker does: with the answer already in the environment. */
function readConfig(env: Record<string, string>): Recorded {
  const script = [
    "const m = await import('./playwright.config.ts');",
    "const v = await import('./tests/e2e/video-evidence.ts');",
    "const r = await import('./tests/e2e/helpers/recording.ts');",
    "const top = m.default.use;",
    "const trace = typeof top.trace === 'string' ? { screenshots: true } : top.trace;",
    "console.log(JSON.stringify({ video: [top, ...m.default.projects.map((p) => p.use)].flatMap((u) => u.video ? [u.video.mode] : []),",
    "  screenshots: trace.screenshots, filmedSpec: v.VIDEO_ON.mode, contextClip: 'recordVideo' in r.recordVideoIfAllowed({ dir: 'd' }) }));",
  ].join(" ");
  const r = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: REPO_ROOT,
    env: { ...process.env, E2E_PORT: "", TOPICS_E2E_LIST_ONLY: "1", E2E_EVIDENCE: "", E2E_VIDEO: "", E2E_NO_VIDEO: "", E2E_TRACE_SCREENCAST: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = r.stdout.toString().trim().split("\n").pop() ?? "";
  if (r.exitCode !== 0 || !out) throw new Error(`config not readable (exit ${r.exitCode}): ${r.stderr.toString().slice(-400)}`);
  return JSON.parse(out) as Recorded;
}

describe("the config under the decision", () => {
  const asked = { E2E_EVIDENCE: "1", E2E_TRACE_SCREENCAST: "1" };

  it("records nothing when the run may not: no video anywhere, no trace screenshots", () => {
    for (const env of [{}, asked]) {
      const off = readConfig({ ...env, TOPICS_E2E_RECORDING: "0" });
      expect(new Set(off.video)).toEqual(new Set(["off"]));
      expect({ screenshots: off.screenshots, filmedSpec: off.filmedSpec, contextClip: off.contextClip }).toEqual({
        screenshots: false,
        filmedSpec: "off",
        contextClip: false,
      });
    }
  }, 60_000);

  it("records as before when the run may", () => {
    const plain = readConfig({ TOPICS_E2E_RECORDING: "1" });
    expect(new Set(plain.video)).toEqual(new Set(["retain-on-failure"]));
    expect(plain.screenshots).toBe(true);
    const on = readConfig({ ...asked, TOPICS_E2E_RECORDING: "1" });
    expect(new Set(on.video)).toEqual(new Set(["on"]));
    expect({ screenshots: on.screenshots, filmedSpec: on.filmedSpec, contextClip: on.contextClip }).toEqual({
      screenshots: true,
      filmedSpec: "on",
      contextClip: true,
    });
  }, 60_000);
});

/** A spec that writes the option by hand records whatever the decision was. */
describe("specs do not switch recording on behind the decision", () => {
  // `clip.ts` launches its own Chromium, which never runs on a Mac.
  const allowed = new Set(["helpers/recording.ts", "helpers/clip.ts", "video-evidence.ts"]);
  const byHand = /\brecordVideo\s*:|\bvideo\s*:\s*(["']on|\{\s*mode\b)/;

  it("go through videoAt, videoIfAllowed or recordVideoIfAllowed", () => {
    const root = resolve(REPO_ROOT, "tests/e2e");
    const offenders = (readdirSync(root, { recursive: true }) as string[])
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => file.endsWith(".ts") && !allowed.has(file))
      .flatMap((file) =>
        readFileSync(resolve(root, file), "utf8")
          .split("\n")
          .flatMap((line, i) => (byHand.test(line) && !/^\s*(\*|\/\/|\/\*)/.test(line) ? [`${file}:${i + 1}`] : [])),
      );
    expect(offenders).toEqual([]);
  });
});
