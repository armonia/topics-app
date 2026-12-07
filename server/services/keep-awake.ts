/**
 * Keep the computer from idle-sleeping while an agent works.
 *
 * Topics held nothing awake by itself: it worked by accident when the Claude CLI
 * launched its own `caffeinate`, and not at all for the other engines. While at
 * least one turn is in flight (the same signal as `/__daemon/idle`) this holds an
 * idle-sleep assertion through a small helper process, and lets it go when the
 * turns end. Idle sleep only: the screen may still turn off, and an explicit
 * sleep (lid, menu) is not blocked.
 *
 * The assertion is the helper's life, so it cannot outlive its need:
 *   - macOS  `caffeinate -i -w <server pid>`
 *   - Linux  `systemd-inhibit --what=idle ... tail --pid=<server pid> -f /dev/null`
 *   - Windows a PowerShell that sets ES_CONTINUOUS | ES_SYSTEM_REQUIRED and waits for the server pid
 * Each one also ends by itself when the server dies, so a crash releases it.
 *
 * Optionally (`dueSoon`, see power-schedule.ts) it is also held during the
 * few minutes before the next scheduled job, so the machine does not idle into
 * sleep right before work it was asked to do. That window ends when the job
 * starts, and the job's own turn takes over.
 */
import { spawn, type ChildProcess } from "node:child_process";

export interface HelperCommand { cmd: string; args: string[] }

type Helper = Pick<ChildProcess, "kill" | "on" | "once">;

/** The helper command for a platform, or null where there is no known way. */
export function helperCommand(platform: NodeJS.Platform, serverPid: number): HelperCommand | null {
  const pid = String(serverPid);
  if (platform === "darwin") return { cmd: "caffeinate", args: ["-i", "-w", pid] };
  if (platform === "linux") {
    return {
      cmd: "systemd-inhibit",
      args: ["--what=idle", "--who=Topics", "--why=An agent is working", "--mode=block", "tail", `--pid=${pid}`, "-f", "/dev/null"],
    };
  }
  if (platform === "win32") {
    const script =
      "Add-Type -Namespace T -Name P -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);';" +
      "[T.P]::SetThreadExecutionState(0x80000001) | Out-Null;" +
      `Wait-Process -Id ${pid} -ErrorAction SilentlyContinue`;
    return { cmd: "powershell", args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script] };
  }
  return null;
}

export interface KeepAwakeDeps {
  /** Is the switch on? Read at every tick, so turning it off releases at once. */
  enabled: () => boolean;
  /** Is any turn in flight? */
  working: () => Promise<boolean>;
  /** Is a scheduled job due within the lead time? Absent = never. */
  dueSoon?: () => boolean;
  platform?: NodeJS.Platform;
  serverPid?: number;
  /** Replaceable so a test does not start a real process. */
  start?: (c: HelperCommand) => Helper;
  log?: (line: string) => void;
}

export function createKeepAwake(deps: KeepAwakeDeps) {
  const command = helperCommand(deps.platform ?? process.platform, deps.serverPid ?? process.pid);
  const start = deps.start ?? ((c: HelperCommand): Helper => spawn(c.cmd, c.args, { stdio: "ignore", windowsHide: true }));
  let helper: Helper | null = null;
  // The "held" line is written once per busy period, so a missing helper tool does not log every retry.
  let announced = false;
  let reason = "a turn is in flight";

  function release() {
    if (!helper) return;
    const h = helper;
    helper = null;
    try { h.kill(); } catch { /* already gone */ }
    deps.log?.("[keep-awake] released");
  }

  function acquire() {
    if (helper || !command) return;
    try {
      const h = start(command);
      helper = h;
      // A helper that dies or never started (tool missing) is dropped: the next tick tries again.
      h.once("exit", () => { if (helper === h) helper = null; });
      h.on("error", () => { if (helper === h) helper = null; });
      if (!announced) {
        announced = true;
        deps.log?.(`[keep-awake] held while ${reason}`);
      }
    } catch {
      helper = null;
    }
  }

  async function tick() {
    let want = false;
    try {
      if (deps.enabled()) {
        // The cheap clock check first: it spares the turn census when a job is due anyway.
        if (deps.dueSoon?.()) { want = true; reason = "a scheduled job is due"; }
        else { want = await deps.working(); reason = "a turn is in flight"; }
      }
    } catch { want = false; }
    if (want) acquire();
    else {
      announced = false;
      release();
    }
  }

  return { tick, release, held: () => helper !== null };
}
