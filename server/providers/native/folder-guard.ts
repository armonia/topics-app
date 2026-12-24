/**
 * The protected folders and credentials, for every shell an agent has: applied at
 * every level, like the kill guard, and in `fixedRefusal`. The rule itself is
 * `lib/shell-guard.ts`, which the CLIs that run their own shell get as a hook.
 */
export { REASON_PROTECTED as REASON_FOLDER, shellRefusal as folderGuardReason } from "../../lib/shell-guard";
