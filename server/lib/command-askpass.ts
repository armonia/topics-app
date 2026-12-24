/**
 * THE ADMINISTRATOR PASSWORD OF A PERSON'S RUN (CHAT-RUN-06).
 *
 * Run under a code block has no terminal, so `sudo` could not ask. This is the
 * channel it asks on: a unix socket of this run alone, in a directory only the
 * server's user can enter, and a `SUDO_ASKPASS` helper that calls it with a
 * one-time code. The server keeps the helper waiting until the person answers
 * in the chat, writes the password into that one reply and forgets it: it is
 * never in a variable that outlives the call, a file, a log, an argument, the
 * environment or a row.
 *
 * `sudo` without `-A` turns to the helper only when it has no terminal AND
 * `DISPLAY` is set (`tgetpass.c`, checked on sudo 1.9.15), hence the
 * placeholder `DISPLAY` when the machine has none.
 *
 * Who may make the field appear: a `sudo` process of this very run, running as
 * root (the setuid one, not a script that borrowed the name). The command the
 * person ran is still code of theirs running as their user: what this stops is
 * a script printing `$SUDO_ASKPASS`'s answer, not a hostile program that
 * already runs as them.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import type { PasswordPrompt } from "../../shared/command-runs";
import { runBounded } from "./bounded-spawn";

/** A unix socket path longer than this is refused by macOS (104 bytes with the NUL). */
const SOCKET_PATH_MAX = 100;
/** How often, and for how long, a sent password is watched before the field goes. */
const CHECK_EVERY_MS = 250;
const CHECK_MAX_MS = 10_000;
/** Deadline of the `ps` and `id` questions: a helper is waiting on the answer. */
const PROBE_TIMEOUT_MS = 5_000;
/** Children of `sudo` that are part of checking the password, not the command it was asked for. */
const NOT_THE_COMMAND = new Set(["askpass", "unix_chkpwd"]);
export const PASSWORD_MAX_CHARS = 1024;

export interface PsRow { pid: number; ppid: number; uid: number; comm: string }

export interface AskpassProbe {
  /** Every process of the machine. */
  table(): Promise<PsRow[]>;
  /** The command line of `pid`. */
  args(pid: number): Promise<string>;
}

/** What `argv` prints, trimmed; empty when it does not start or does not answer in time. */
async function answerOf(argv: string[]): Promise<string> {
  return (await runBounded(argv, { timeoutMs: PROBE_TIMEOUT_MS })).stdout.trim();
}

const psProbe: AskpassProbe = {
  async table() {
    const out = await answerOf(["ps", "-A", "-o", "pid=,ppid=,uid=,comm="]);
    const rows: PsRow[] = [];
    for (const line of out.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/);
      if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), comm: basename(m[4]!) });
    }
    return rows;
  },
  args: (pid) => answerOf(["ps", "-o", "args=", "-p", String(pid)]),
};

/**
 * Is `pid` a `sudo` of the run led by `leader`? Returns its command line. The
 * e2e bench (`TOPICS_E2E`) stands in a script named `sudo`, which cannot be root.
 */
export async function sudoOfRun(pid: number, leader: number, probe: AskpassProbe, allowUnprivileged = process.env.TOPICS_E2E === "1"): Promise<string | null> {
  const byPid = new Map((await probe.table()).map((r) => [r.pid, r]));
  const row = byPid.get(pid);
  if (!row || row.comm !== "sudo" || (row.uid !== 0 && !allowUnprivileged)) return null;
  for (let at: PsRow | undefined = row, hops = 0; at && hops < 64; at = byPid.get(at.ppid), hops++) {
    if (at.pid === leader) return (await probe.args(pid)) || "sudo";
  }
  return null;
}

export interface Askpass {
  /** What the run's environment gets. */
  env(base: Record<string, string | undefined>): Record<string, string>;
  /** The field to draw now, or null. */
  prompt(): PasswordPrompt | null;
  /** Hand the password to the `sudo` that asked. False when that question is no longer open. */
  answer(promptId: string, password: string): boolean;
  /** Is `promptId` the question open now (Cancel)? */
  isOpen(promptId: string): boolean;
  close(): void;
}

interface Waiting { pid: number; command: string; reply: (res: Response) => void }

/** The account the server runs as, asked to the system: Bun reads `$USER`, which a daemon may not have. */
async function accountName(): Promise<string> {
  return (await answerOf(["id", "-un"])) || userInfo().username;
}

export function openAskpass(o: {
  /** The run's group leader, once spawned. */
  leader: () => number | null;
  onChange: (prompt: PasswordPrompt | null) => void;
  probe?: AskpassProbe;
  curl?: string | null;
}): Askpass | null {
  const curl = o.curl === undefined ? Bun.which("curl") : o.curl;
  if (process.platform === "win32" || !curl) return null;
  const probe = o.probe ?? psProbe;
  const code = randomBytes(24).toString("hex");
  let dir: string;
  try { dir = mkdtempSync(join(tmpdir(), "topics-ask-")); } catch { return null; }
  const socket = join(dir, "s");
  const helper = join(dir, "askpass");
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

  const queue: Waiting[] = [];
  /** Times each `sudo` has asked: a second question from the same one means the password was wrong. */
  const asked = new Map<number, number>();
  let shown: { id: string; pid: number; command: string; attempt: number; phase: "asking" | "checking" } | null = null;
  let checking: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  /** Read before the first question is shown. */
  let user = "";
  const view = (): PasswordPrompt | null => shown && {
    id: shown.id, user, host: hostname().replace(/\.local$/, ""),
    command: shown.command, attempt: shown.attempt, phase: shown.phase,
  };
  const stopChecking = () => { if (checking) clearTimeout(checking); checking = null; };
  const show = () => {
    const next = queue[0];
    if (!next) return;
    const attempt = (asked.get(next.pid) ?? 0) + 1;
    asked.set(next.pid, attempt);
    shown = { id: randomBytes(8).toString("hex"), pid: next.pid, command: next.command, attempt, phase: "asking" };
    o.onChange(view());
  };
  const clear = () => {
    stopChecking();
    if (!shown) return;
    shown = null;
    o.onChange(null);
    show();
  };
  /**
   * After a password nothing says it was right: `sudo` either asks again (wrong)
   * or goes on to its command. Gone, or running it, and the field leaves.
   */
  const watch = (pid: number) => {
    const since = Date.now();
    stopChecking();
    const later = () => {
      // One `ps` at a time: the next look is armed when this one has answered.
      const timer = setTimeout(async () => {
        const rows = await probe.table();
        // Stopped or replaced while `ps` ran: this answer is about an old question.
        if (checking !== timer) return;
        const gone = !rows.some((r) => r.pid === pid);
        const running = rows.some((r) => r.ppid === pid && !NOT_THE_COMMAND.has(r.comm));
        if (gone || running || Date.now() - since > CHECK_MAX_MS) clear();
        else later();
      }, CHECK_EVERY_MS);
      checking = timer;
    };
    later();
  };

  const refused = () => new Response(null, { status: 403 });
  let server: ReturnType<typeof Bun.serve>;
  try {
    if (Buffer.byteLength(socket) > SOCKET_PATH_MAX) throw new Error("socket path too long");
    server = Bun.serve({
      unix: socket,
      async fetch(req: Request, srv) {
        // The helper waits for a person: no idle cut.
        srv.timeout(req, 0);
        const [given = "", pidText = ""] = (await req.text()).trim().split(" ");
        if (closed || given.length !== code.length || !timingSafeEqual(Buffer.from(given), Buffer.from(code))) return refused();
        const pid = Number(pidText);
        const leader = o.leader();
        const command = Number.isSafeInteger(pid) && pid > 1 && leader ? await sudoOfRun(pid, leader, probe) : null;
        if (!command) return refused();
        user ||= await accountName();
        // The run can have ended while the system was answering: nobody would reply.
        if (closed) return refused();
        return new Promise<Response>((reply) => {
          // Asking again while its last password is being checked: that one was wrong.
          if (shown?.pid === pid) { stopChecking(); shown = null; queue.unshift({ pid, command, reply }); show(); return; }
          queue.push({ pid, command, reply });
          if (!shown) show();
        });
      },
    });
    writeFileSync(helper, [
      "#!/bin/sh",
      "# Topics: asks the chat for the password sudo wants. One run, one code.",
      // -q first: a user's .curlrc must not trace what comes back.
      `printf '%s %s' ${code} "$PPID" | ${quote(curl)} -q -s -f --unix-socket ${quote(socket)} --data-binary @- http://askpass/`,
      "",
    ].join("\n"), { mode: 0o700 });
    chmodSync(helper, 0o700);
  } catch (error) {
    console.warn("[askpass] no password channel for this run:", error instanceof Error ? error.message : error);
    rmSync(dir, { recursive: true, force: true });
    return null;
  }

  return {
    env: (base) => ({ SUDO_ASKPASS: helper, ...(base.DISPLAY ? {} : { DISPLAY: ":topics" }) }),
    prompt: view,
    isOpen: (promptId) => shown?.id === promptId && shown.phase === "asking",
    answer(promptId, password) {
      if (!shown || shown.id !== promptId || shown.phase !== "asking") return false;
      const waiting = queue.shift();
      if (!waiting || waiting.pid !== shown.pid) return false;
      waiting.reply(new Response(`${password}\n`));
      shown.phase = "checking";
      o.onChange(view());
      watch(shown.pid);
      return true;
    },
    close() {
      if (closed) return;
      closed = true;
      stopChecking();
      for (const w of queue.splice(0)) w.reply(refused());
      const had = !!shown;
      shown = null;
      if (had) o.onChange(null);
      // Not forced: the replies just given still have to leave.
      void server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
