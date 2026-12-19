/**
 * Heavy pre-review checks on a remote machine, with a local fallback.
 *
 * The command template comes from the environment (`TOPICS_HEAVY_CHECK_QUEUE`),
 * with `{cwd}` and `{cmd}` placeholders. Empty (the default) = everything runs
 * locally as before. Hosts, addresses and credentials belong to the external
 * command the template calls; none of them is in this repo.
 *
 * With `TOPICS_HEAVY_CHECK_PROBE` set, contact runs that command instead of the
 * queue template: a template that copies the whole checkout before running
 * anything would otherwise never answer within the deadline.
 *
 * Contact is probed first with a short deadline (`CONTACT_TIMEOUT_MS`): a node
 * that does not answer, or a contact command that fails, sends the check back
 * to this machine long before the check's own timeout. Once the node has
 * answered, its verdict stands: a real red is never re-run locally to hide it.
 */
import type { CheckRun, ReviewCheck } from "../../shared/board-contract";

export const HEAVY_QUEUE_ENV = "TOPICS_HEAVY_CHECK_QUEUE";
/** Optional light contact command (same `{cwd}` placeholder): empty = probe with the queue template. */
export const HEAVY_PROBE_ENV = "TOPICS_HEAVY_CHECK_PROBE";
/** How long the node has to answer a probe before the check runs locally. */
export const CONTACT_TIMEOUT_MS = 30_000;

/** Checks worth moving off this machine: e2e, the unit suites and the builds. */
const HEAVY_RE = /\b(e2e|playwright|test:unit|test:touched|bun test|build|vite build)\b/;

export function isHeavyCheck(cmd: string): boolean {
  return HEAVY_RE.test(cmd);
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Fills the template: both values are shell-quoted, so the template holds no quotes of its own. */
export function remoteCommand(template: string, cwd: string, cmd: string): string {
  // One pass: a value that itself contains a placeholder is never substituted again.
  return template.replace(/\{(cwd|cmd)\}/g, (_m, k: string) => shQuote(k === "cwd" ? cwd : cmd));
}

/** True when `cmd` leaves this machine under `template`: the memory brakes then skip it. */
export function runsRemotely(template: string, cmd: string): boolean {
  return template.trim() !== "" && isHeavyCheck(cmd);
}

/**
 * Held while a command runs on THIS machine (the round's memory wait): a check
 * sent to the node skips it, but one that falls back here must pay it.
 */
export type LocalGate = (name: string) => Promise<() => void>;

type ExecOpts = { cwd: string; timeoutMs: number; signal?: AbortSignal; localGate?: LocalGate };

type Exec<O extends ExecOpts> = (
  check: ReviewCheck,
  opts: O,
) => Promise<CheckRun>;

export function withRemoteFallback<O extends ExecOpts>(
  inner: Exec<O>,
  template: string,
  contactMs: number = CONTACT_TIMEOUT_MS,
  probeTemplate: string = "",
): Exec<O> {
  if (!template.trim()) return inner;
  return async (check, opts) => {
    if (!isHeavyCheck(check.cmd)) return inner(check, opts);
    const probeCheck: ReviewCheck = { name: `${check.name} (contatto)`, cmd: remoteCommand(probeTemplate.trim() ? probeTemplate : template, opts.cwd, "true") };
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), contactMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
    let reachable = false;
    let why = "";
    try {
      const probe = await Promise.race([
        inner(probeCheck, { ...opts, timeoutMs: contactMs, signal }),
        new Promise<null>((resolve) => deadline.signal.addEventListener("abort", () => resolve(null), { once: true })),
      ]);
      reachable = probe?.ok === true;
      why = probe === null || probe.timedOut ? "nessuna risposta" : `contatto uscito ${probe.code}`;
    } catch (e) {
      why = e instanceof Error ? e.message : String(e);
    } finally {
      clearTimeout(timer);
    }
    if (opts.signal?.aborted) return inner(check, opts);
    if (!reachable) {
      const release = opts.localGate ? await opts.localGate(check.name) : () => {};
      let run: CheckRun;
      try {
        run = await inner(check, opts);
      } finally {
        release();
      }
      return { ...run, ranOn: "local", tail: `[nodo remoto non raggiunto: ${why}; eseguito in locale]\n${run.tail}` };
    }
    const run = await inner({ ...check, cmd: remoteCommand(template, opts.cwd, check.cmd) }, opts);
    // The row keeps the declared command, not the transport.
    return { ...run, cmd: check.cmd, ranOn: "remote" };
  };
}
