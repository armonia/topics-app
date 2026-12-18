/**
 * The production `CommandRunner`: scheduled commands run in the registry of
 * processes (`routes/processes-commands.ts`, origin `job`), and what the engine
 * reads back comes from the files and the process groups the wrapper leaves,
 * never from the registry's memory. That is why a run still closes when
 * `scripts.json` was lost or the server restarted (R12).
 */
import { existsSync } from "node:fs";
import { readExitCode } from "../lib/command-process";
import { listCommandProcessGroups, type CommandProcessGroup, type ProcessGroupIdentity } from "../lib/command-process-groups";
import { readFileEnd } from "../lib/file-tail";
import { exitPathOf, logPathOf, stderrPathOf, timeoutMarkPathOf } from "../routes/processes-persist";
import { setJobCommandEndListener, startJobCommandProcess, stopJobCommand } from "../routes/processes-commands";
import type { CommandRunner } from "./command-action";
import { commandLife, kernelProbes, type LifeProbes } from "./command-life";
import { OUTPUT_TAIL_BYTES } from "./command-action";

const JOB_OWNER = /^job:(.+)$/;

const tailOf = (path: string) => readFileEnd(path, OUTPUT_TAIL_BYTES)?.text ?? "";

/**
 * The state of one sweep round: the registry as read at its start and the
 * kernel's answers per pgid and pid. A sweep used to re-read the whole
 * registry file for every open run and ask `proc_pidinfo` for every group,
 * all synchronous on the main thread: with ~90 groups on a loaded Mac one
 * sweep held the event loop for seconds.
 */
interface Round {
  groups: CommandProcessGroup[] | null;
  alive: Map<number, boolean>;
  identity: Map<number, ProcessGroupIdentity | null>;
}

export function createRegistryRunner(
  probes: LifeProbes = kernelProbes,
  registry: { list(): CommandProcessGroup[] } = { list: listCommandProcessGroups },
): CommandRunner & { onEnd: typeof setJobCommandEndListener } {
  let round: Round | null = null;
  const groups = () => {
    if (!round) return registry.list();
    return round.groups ??= registry.list();
  };
  const remember = <K, V>(cache: Map<K, V> | undefined, key: K, ask: () => V): V => {
    if (!cache) return ask();
    if (cache.has(key)) return cache.get(key) as V;
    const answer = ask();
    cache.set(key, answer);
    return answer;
  };
  // A probe that throws is not remembered: `commandLife` reads the throw as `unknown`.
  const roundProbes: LifeProbes = {
    groupAlive: (pgid) => remember(round?.alive, pgid, () => probes.groupAlive(pgid)),
    identityOf: (pid) => remember(round?.identity, pid, () => probes.identityOf(pid)),
  };
  return {
    round(work) {
      if (round) return work();
      round = { groups: null, alive: new Map(), identity: new Map() };
      try { return work(); } finally { round = null; }
    },
    start(spec) {
      const { processId } = startJobCommandProcess(spec);
      return { processId };
    },
    life: (processId) => commandLife(groups().find((group) => group.processId === processId), roundProbes),
    report(processId) {
      const exitCode = readExitCode(exitPathOf(processId));
      return exitCode === null ? null : { exitCode, timedOut: existsSync(timeoutMarkPathOf(processId)) };
    },
    stop: stopJobCommand,
    tails: (processId) => ({ stdout: tailOf(logPathOf(processId)), stderr: tailOf(stderrPathOf(processId)) }),
    jobGroups: () => groups().flatMap((group) => {
      const owner = JOB_OWNER.exec(group.ownerKey);
      return owner && commandLife(group, roundProbes) !== "dead" ? [{ processId: group.processId, jobId: owner[1] }] : [];
    }),
    onEnd: setJobCommandEndListener,
  };
}
