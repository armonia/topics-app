/**
 * The fields of a detached turn's spec that only the Rust turn host
 * (`native/turn-host`) reads, beside the `TurnSpec` of the Bun host
 * (`turn-host.ts`), which ignores them. The server composes both in
 * `provider.ts`, before knowing which host takes the turn.
 */

export interface RustHostExtras {
  /**
   * Every Topics tool name (`topicsToolNames`), next to `topics`. The Rust host
   * has no table of its own: it sends exactly these names to
   * `/api/topics-tools/call`.
   */
  topicsTools?: string[];
  /** What the Rust host's permission gate reads from the server (`host-guards.ts`); absent = none of these allowances or refusals. */
  guards?: HostGuards;
}

export interface HostGuards {
  /** The checkout the server runs from: a `bash` that would move its HEAD or rewrite its index is refused. */
  productionRoot?: string;
  /** Folder every Topics worktree lives in: its regenerable build folders may be removed. */
  worktreeRoot?: string;
  /** The `agentDeletableFolders` setting, split: folders whose contents an agent may `rm -r`. */
  deletableFolders?: string[];
  /** `native-write-roots.json`, read again at every `write_file` and `edit_file`. */
  writeRootsFile?: string;
}
