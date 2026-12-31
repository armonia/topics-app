/**
 * The server's facts the Rust turn host's permission gate needs, sent in the
 * turn spec: the same ones `agent-loop.ts` puts in its `TurnScope` for the
 * in-process path, read per turn as there, plus where `native-write-roots.json`
 * lives (the host reads the file itself at every write, as `tools.ts` does).
 */

import { join } from "path";
import { PRODUCTION_CHECKOUT_ROOT } from "../../lib/live-checkout-branch-guard";
import { worktreeRootDir } from "../../services/worktree-root";
import { getAppSettings } from "../../services/app-settings";
import { splitErasableFolders } from "../../lib/deletable-folders";
import { resolveAppDataDir } from "../../../scripts/lib/state/data-dir";
import { WRITE_ROOTS_FILE } from "./write-roots";
import type { HostGuards } from "./turn-spec";

export function hostGuards(): HostGuards {
  return {
    ...(PRODUCTION_CHECKOUT_ROOT ? { productionRoot: PRODUCTION_CHECKOUT_ROOT } : {}),
    worktreeRoot: worktreeRootDir(),
    deletableFolders: splitErasableFolders(getAppSettings().agentDeletableFolders),
    writeRootsFile: join(resolveAppDataDir(), WRITE_ROOTS_FILE),
  };
}
