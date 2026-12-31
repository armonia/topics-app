/**
 * Boot wiring for the external-session limit resume (see
 * `services/external-limit-resume.ts`): the timer and the real CLI launch.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { buildSafeEnv, resolveCliPath } from "../providers/claude/cli-launch";
import { quietSkip } from "../../scripts/lib/db/quiet-mode";
import { bootTimerDelay } from "../lib/boot-timer-delay";
import { RESUME_PROMPT, runExternalLimitResume, type StoppedSession } from "../services/external-limit-resume";

const EVERY_MS = 10 * 60_000;
const TURN_DEADLINE_MS = 60 * 60_000;

/** One `claude -p --resume` turn, killed at its deadline; true when it exited 0. */
function resumeWithCli(s: StoppedSession): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn(resolveCliPath(), ["-p", "--resume", s.sessionId, RESUME_PROMPT], {
      cwd: s.cwd, stdio: "ignore", env: buildSafeEnv(),
    });
    const timer = setTimeout(() => proc.kill("SIGTERM"), TURN_DEADLINE_MS);
    proc.on("error", () => { clearTimeout(timer); resolve(false); });
    proc.on("exit", (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}

/** Opt-in: a resume is a paid turn, so nothing runs unless `TOPICS_RESUME_EXTERNAL_LIMITS=1`. */
export function startExternalLimitResume(deps: { appDataDir: string; knownSessionIds: () => Iterable<string> }): void {
  if (process.env.TOPICS_E2E === "1" || process.env.TOPICS_RESUME_EXTERNAL_LIMITS !== "1" || quietSkip("external session limit resume")) return;
  const round = () => void runExternalLimitResume({
    knownSessionIds: deps.knownSessionIds,
    statePath: join(deps.appDataDir, "external-limit-resume.json"),
    resume: resumeWithCli,
    log: (m) => console.log("[external-limit-resume] " + m),
  }).catch((err) => console.warn("[external-limit-resume] round failed:", (err as Error).message));
  setTimeout(() => { round(); setInterval(round, EVERY_MS).unref?.(); }, bootTimerDelay(2 * 60_000)).unref?.();
}
