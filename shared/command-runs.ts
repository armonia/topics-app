/**
 * A run of a command from the chat (Run under a code block of a reply,
 * CHAT-RUN-03 / CMDRUN-06), as the server keeps it in `command_runs` and the
 * client reads it. One shape for both sides.
 */
/** `cancelled`: the person refused the administrator rights the run asked for (CHAT-RUN-06). */
export type RunStatus = "running" | "done" | "error" | "stopped" | "cancelled" | "unknown";

/** The administrator password a running command waits for (CHAT-RUN-06). Never the password. */
export interface PasswordPrompt {
  id: string;
  user: string;
  host: string;
  /** The command line of the `sudo` that asks. */
  command: string;
  /** 1 on the first question; higher means the last password was wrong. */
  attempt: number;
  /** `checking`: a password was sent and `sudo` has not said yet. */
  phase: "asking" | "checking";
}

/** What the passkey of a phone is asked to sign (CHAT-RUN-06). */
export interface AdminConfirm {
  /** Chosen by the Mac service for this one request. */
  nonce: string;
  command: string;
  cwd: string;
  /** The person's passkeys registered for this site. */
  credentialIds: string[];
  expiresInMs: number;
}

/** `output` is null while it runs: then it is read from the registry's cursor (`GET /api/scripts/:id/output`). */
export interface CommandRun {
  runId: string;
  blockKey: number;
  command: string;
  cwd: string;
  status: RunStatus;
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
  output: string | null;
  droppedLines: number;
  /** The question, only in the answer to the window that pressed Run. */
  password?: PasswordPrompt;
  /** It waits for the password, typed in the window that pressed Run. */
  waitingPassword?: true;
  /** It waits for the person to confirm on the server's Mac. */
  waitingMac?: true;
  /** The confirmation, only in the answer to the window of the phone that pressed Run. */
  confirm?: AdminConfirm;
  /** It waits for that window. */
  waitingPhone?: true;
  /** It failed asking for administrator rights this server cannot offer: the terminal is the way. */
  passwordUnavailable?: true;
}
