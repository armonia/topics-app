/**
 * Whether a run may record frames: Playwright `video`, trace `screenshots`,
 * `recordVideo`.
 *
 * On a Mac, a WebKit that records while the screen is locked or off leaves one
 * IOSurface per frame in WindowServer, freed only at unlock; at 65535
 * WindowServer aborts and every app closes with it (2026-12-24,
 * microsoft/playwright#43066). DOM snapshots and screenshots take another road.
 * So on a Mac outside CI nothing records unless asked, nothing records while the
 * screen is locked, and the display is kept awake while a run films.
 *
 * The process that starts the run decides once and hands the answer down in the
 * environment: workers load the config again and must neither decide twice nor
 * start a second `caffeinate`.
 */
import { execFileSync, spawn } from "node:child_process";

export type RecordingFacts = {
  platform: NodeJS.Platform;
  ci: boolean;
  /** The browsers run on another machine: nothing is drawn here. */
  remoteBrowsers: boolean;
  requested: boolean;
  screenLocked: boolean;
};

type RecordingPlan = { record: boolean; keepAwake: boolean; notice?: string };

const LOCKED_NOTICE =
  "[e2e] Not recording: this Mac's screen is locked or off and filming would crash WindowServer " +
  "(microsoft/playwright#43066). Tests still run; film the clip on the Linux node or in CI (clip-consegna.yml).";

/** True where a recording browser can take WindowServer down. */
const drawsOnThisMac = (f: Pick<RecordingFacts, "platform" | "ci" | "remoteBrowsers">): boolean =>
  f.platform === "darwin" && !f.ci && !f.remoteBrowsers;

export function planRecording(facts: RecordingFacts): RecordingPlan {
  if (!drawsOnThisMac(facts)) return { record: true, keepAwake: false };
  if (!facts.requested) return { record: false, keepAwake: false };
  if (facts.screenLocked) return { record: false, keepAwake: false, notice: LOCKED_NOTICE };
  return { record: true, keepAwake: true };
}

/** Reads `ioreg -n Root -d1 -a`: the key is absent while the screen is unlocked. */
export const screenIsLocked = (plist: string): boolean => /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(plist);

export const recordingRequested = (env: NodeJS.ProcessEnv): boolean =>
  env.E2E_VIDEO === "1" || env.E2E_EVIDENCE === "1" || env.E2E_TRACE_SCREENCAST === "1";

/** A state that cannot be read counts as locked: a missing clip costs less than a dead session. */
function readScreenLocked(): boolean {
  try {
    return screenIsLocked(execFileSync("ioreg", ["-n", "Root", "-d1", "-a"], { encoding: "utf8" }));
  } catch {
    return true;
  }
}

/** The answer handed down to child processes; unset means nobody restricted this run. */
export const recordingAllowed = (): boolean => process.env.TOPICS_E2E_RECORDING !== "0";

/**
 * Decides for this process tree, once, and returns whether it may record.
 * Call it from the process that stays alive for the whole run: the display is
 * held awake until that process exits.
 */
export function settleRecording(
  requested = recordingRequested(process.env),
  remoteBrowsers = !!process.env.PW_TEST_CONNECT_WS_ENDPOINT,
): boolean {
  if (process.env.TOPICS_E2E_RECORDING !== undefined) return recordingAllowed();
  const where = { platform: process.platform, ci: process.env.GITHUB_ACTIONS === "true", remoteBrowsers };
  const plan = planRecording({ ...where, requested, screenLocked: requested && drawsOnThisMac(where) && readScreenLocked() });
  process.env.TOPICS_E2E_RECORDING = plan.record ? "1" : "0";
  if (plan.notice) console.warn(plan.notice);
  // `-d -i` hold the display and the machine awake; never `-u`, which would light a screen that is off.
  if (plan.keepAwake) spawn("caffeinate", ["-d", "-i", "-w", String(process.pid)], { stdio: "ignore" }).unref();
  return plan.record;
}

/** For `test.use({ video })`, which wins over the config. */
export const videoIfAllowed = <const T>(option: T): T | "off" => (recordingAllowed() ? option : "off");

/** Spread into `browser.newContext()`: contexts opened by a spec do not read the `video` option. */
export const recordVideoIfAllowed = <T extends object>(recordVideo: T): { recordVideo?: T } =>
  recordingAllowed() ? { recordVideo } : {};
