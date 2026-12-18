/**
 * The external sessions census, run off the main thread.
 *
 * One scan stats ~5k Claude transcripts and reads ~5k jcode session files.
 * On the loop that was the top frame of the `[LAG]` stalls under the
 * dispatcher tick and the worktree sweep (2026-12-14, `[LAG-PROFILE]`).
 * The worker lives as long as the server, so the scanners' per-file caches
 * survive between scans exactly as they did on the main thread.
 */
import { scanAllExternalSessions } from "./external-sessions-registry";

export interface CensusRequest {
  id: number;
  knownSessionIds: string[];
  candidatePaths: string[];
  projectsDir: string;
  windowMs: number;
  activeMs: number;
  nowMs: number;
}

declare const self: { onmessage: ((e: { data: CensusRequest }) => void) | null; postMessage(v: unknown): void };

self.onmessage = (e) => {
  const req = e.data;
  try {
    const sessions = scanAllExternalSessions({
      knownSessionIds: new Set(req.knownSessionIds),
      candidatePaths: req.candidatePaths,
      // The board id is put back on the main thread: the function cannot cross.
      projectIdFor: () => "",
      projectsDir: req.projectsDir,
      worktreeRoot: "",
      windowMs: req.windowMs,
      activeMs: req.activeMs,
      nowMs: req.nowMs,
    });
    self.postMessage({ id: req.id, sessions });
  } catch (err) {
    self.postMessage({ id: req.id, error: String(err) });
  }
};
