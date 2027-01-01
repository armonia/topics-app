/**
 * The ONE list of the files and folders that belong to a Topics instance and
 * follow the primary when it moves to another computer (`primary-switch.ts`).
 *
 * Three readers share it:
 *  - the switch walks it to build the bundle on the old primary;
 *  - the receiver takes it as its closed list (`accept` is what a bundle name
 *    may look like below the prefix, nothing else is ever written);
 *  - the server modules that read one of these files take their path from
 *    here (`instanceEntryPath`), so a file the server reads and the switch
 *    does not carry cannot exist unnoticed: `tests/unit/instance-files-covered.test.ts`
 *    fails if the server reads a state file that is neither listed here nor
 *    excluded there with a reason.
 *
 * The CLI transcripts are not here: they live in the CLI's own projects folder
 * and are found through the DB (`collectTranscripts`).
 */
import { join } from "node:path";

/** Which folder of an instance an entry lives under (the resolvers of `data-dir.ts` say where each one is). */
export type InstanceRoot = "state" | "secrets" | "app-data" | "data";

/** What a bundle file becomes on the receiver, by the entry it matched. */
export type InstanceKind = "state" | "secrets" | "app-data" | "media" | "uploads" | "context-files" | "views" | "kept-transcripts";

export interface InstanceDirs {
  stateDir?: string;
  secretsDir?: string;
  appDataDir?: string;
  /** The data folder inside the state root (`resolveDataDir`): where `views/` and `claude-transcripts/` live. */
  dataDir?: string;
}

export interface InstanceEntry {
  kind: InstanceKind;
  /** First segment of the name in the bundle (`state/nodes/x.token`, `media/photo.png`). */
  prefix: string;
  root: InstanceRoot;
  /** Folder below the root that the prefix stands for: the bundle name is relative to it. Empty for the root itself. */
  base: string;
  /** The file or folder, relative to `base`. Empty for the whole of `base`. */
  path: string;
  type: "file" | "folder";
  /** Regex sources (anchored by the reader) for the part of a bundle name after the prefix. The closed list. */
  accept: readonly string[];
  /** Also looked for here when it is not under `root`: the installation id of a state that never moved to the secrets folder. */
  fallbackRoot?: InstanceRoot;
}

/** The licence is verified against the installation id, so the id travels with it. */
export const LICENSE_TOKEN: InstanceEntry = {
  kind: "state", prefix: "state", root: "state", base: "", path: "license-token", type: "file", accept: ["license-token"],
};

function rootDir(root: InstanceRoot, dirs: InstanceDirs): string {
  const dir = { state: dirs.stateDir, secrets: dirs.secretsDir, "app-data": dirs.appDataDir, data: dirs.dataDir }[root];
  if (!dir) throw new Error(`the ${root} folder is not known here`);
  return dir;
}

/** The folder a whole bundle prefix lands in: `base` below the root of its entry. */
export function instanceBaseDir(entry: InstanceEntry, dirs: InstanceDirs): string {
  return join(rootDir(entry.root, dirs), entry.base);
}

/** Where an entry lives, resolved from the folders the caller got from the `data-dir.ts` functions. */
export function instanceEntryPath(entry: InstanceEntry, dirs: InstanceDirs): string {
  return join(instanceBaseDir(entry, dirs), entry.path);
}
