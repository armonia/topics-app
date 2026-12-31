/**
 * WHAT HAPPENS TO A MAIL AFTER THE YES, kept out of `outbound.ts` so the route
 * stays the gate and this file stays the send.
 *
 * One road to the CLI for the leg that held the question and for a yes given
 * on a question nobody polls any more (a restart, an agent that stopped), and
 * every outcome written in the delivery register: see
 * `lib/outbound-mail-ledger.ts` for its states and the boot rule.
 *
 * A SEND THAT WAS CUT RESUMES BY ITSELF (decided 28/11). A row left `unknown`
 * (the server stopped mid-send, or the CLI hit its deadline) is reconciled after
 * a wait: the sent folder of the account is searched read-only
 * (`lib/outbound-mail-reconcile.ts`) and the row moves with a conditional
 * transition of the register, so a boot timer, a retry timer and a second boot
 * cannot both send. Found: delivered, never resent. Proven absent (Gmail): sent
 * again, once per row (`MAIL_SENDS_CAP`). Anything less than proof: left
 * `unknown` and told once.
 */
import type { Database } from "bun:sqlite";
import { CLI_SEARCH_DIRS, resolveCliPath, runCli } from "../lib/outbound-cli";
import { OutboundConfigError, pickAccount, readMailConfig, type EnvMap, type MailAccount } from "../lib/outbound-config";
import { CONFIRM_LABEL } from "../lib/outbound-gate";
import { createMailLedger, DEADLINE_DETAIL, messageIdOf, pickChatMailRow, registerPendingMailAnswer, registerMailChatAnswer, type MailLedger, type MailPayload, type MailSentRecord } from "../lib/outbound-mail-ledger";
import { quietSkip } from "../../scripts/lib/db/quiet-mode";
import { READ_OUTPUT_CHARS, reconcileMail, SENT_LOOKBACK_MS } from "../lib/outbound-mail-reconcile";
import { discardStaging, verifyFrozen } from "../lib/outbound-staging";

/** The subject line is quoted in the card trace; a book is not a subject. */
const SUBJECT_TRACE_CHARS = 120;

/** A one-line quote of a subject: enough to recognise it, not enough to repeat it. */
export function shortSubject(subject: string): string {
  const flat = subject.replace(/\s+/g, " ").trim();
  return flat.length > SUBJECT_TRACE_CHARS ? `${flat.slice(0, SUBJECT_TRACE_CHARS)}...` : flat;
}

/**
 * The minimal environment a child gets. Not `process.env`: a CLI that reaches
 * the network has no business reading the server's tokens, and a short explicit
 * list is the only form of that promise anyone can check.
 *
 * `USER` IS IN THE LIST BECAUSE IT WAS MEASURED, not to be safe. Both CLIs read
 * their credentials from the macOS Keychain, and with `env -i` plus PATH and
 * HOME the lookup never returns: `gws drive files list` printed "Using keyring
 * backend: keyring" and then hung past 25s, twice. With `USER` present the same
 * call answered in a second (probed 2026-09-16 on this machine). A hang is the
 * worst shape this could have taken: it looks like a slow network, it burns the
 * whole CLI deadline, and it would have been discovered only in production.
 * `TMPDIR` was probed separately and changes nothing, so it is not here.
 */
export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: CLI_SEARCH_DIRS.join(":"),
    HOME: process.env.HOME ?? "",
    USER: process.env.USER ?? "",
    ...extra,
  };
}

/** The argv of one message, per transport. Arrays only: never a shell string. */
function mailArgv(account: MailAccount, message: {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  attachments: string[];
}): string[] {
  if (account.transport === "exchange") {
    // The Exchange box is driven through its MCP-shaped CLI: one tool name and
    // one JSON argument. `confirm` is true here because the human gate above
    // is the confirmation that CLI is asking for.
    const payload = {
      to: message.to,
      subject: message.subject,
      text: message.body,
      ...(message.cc ? { cc: message.cc } : {}),
      ...(message.attachments.length ? { attachments: message.attachments.map((path) => ({ path })) } : {}),
      confirm: true,
    };
    return ["mail_send", JSON.stringify(payload)];
  }
  const argv = [
    account.name,
    "gmail",
    "+send",
    "--to",
    message.to,
    "--subject",
    message.subject,
    "--body",
    message.body,
  ];
  if (message.cc) argv.push("--cc", message.cc);
  for (const path of message.attachments) argv.push("--attach", path);
  return argv;
}

export interface MailSendDeps {
  db: Database;
  ledger?: MailLedger;
  env: EnvMap;
  searchDirs?: string[];
  cliTimeoutMs: number;
  trace: (sessionKey: string, line: string) => boolean;
  json: (data: unknown, status?: number) => Response;
  /**
   * How long after a cut the sent folder is searched. Default: the CLI deadline
   * plus 30 s, because a CLI child orphaned by the dead server may still be
   * finishing its send, and Gmail search must have indexed it.
   */
  reconcileDelayMs?: number;
  /** The waits before each new search when one fails; after the last the card is told once. */
  reconcileRetryMs?: number[];
  /** Injected so a test does not sleep for minutes. Default: an unref'd `setTimeout`. */
  schedule?: (run: () => void, ms: number) => void;
}

/**
 * The person's yes is one send; the server adds at most one of its own. A
 * resend that is cut again (a big attachment on a slow link, a CLI that hangs)
 * is told once and left to a person, never sent in a loop.
 */
const MAIL_SENDS_CAP = 2;

/** 1, 5, 15 and 60 minutes: a mailbox that does not answer now is given an hour, then the next boot. */
const RECONCILE_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

const detachedTimer = (run: () => void, ms: number): void => {
  const timer = setTimeout(run, ms);
  timer.unref?.();
};

export function createMailSend(deps: MailSendDeps) {
  const { trace, json, env, cliTimeoutMs } = deps;
  const reconcileDelayMs = deps.reconcileDelayMs ?? cliTimeoutMs + 30_000;
  const retryMs = deps.reconcileRetryMs ?? RECONCILE_RETRY_MS;
  const schedule = deps.schedule ?? detachedTimer;
  // THE REGISTER OF THE SENDS, the schedule engine's own (`deliveries`): see
  // `lib/outbound-mail-ledger.ts` for the states and why there is no second one.
  const ledger = deps.ledger ?? createMailLedger(deps.db);

  /**
   * The answer a key already decided gets, whatever leg or retry asks: the
   * bridge that lost the HTTP answer of the send reads it here, and nothing is
   * spawned a second time.
   */
  const answerKnown = (key: string, hold?: string): Response => {
    const row = ledger.registry.get(key);
    if (!row || row.state === "pending" || row.state === "delivering") return json({ pending: true, ...(hold ? { hold } : {}) });
    if (row.state === "delivered") {
      let record: Partial<MailSentRecord> = {};
      try { record = JSON.parse(row.detail ?? "{}") as MailSentRecord; } catch { /* an older detail is still a send */ }
      return json({ sent: true, ...record });
    }
    if (row.state === "delivery_failed") return json({ error: row.detail ?? "the send failed", code: "send_failed" }, 502);
    if (row.state === "unknown") return json({ unknown: true, reason: row.detail ?? "the server stopped while this mail was being sent" });
    return json({ refused: true, reason: row.detail ?? "the person did not confirm" });
  };

  /**
   * AFTER THE YES, the one road to the CLI, for the leg that held the question
   * and for a click that arrives after a restart alike. With a key the row is
   * already `delivering` (written before this is called), and its outcome is
   * written here.
   */
  const sendConfirmed = async (
    message: MailPayload,
    account: MailAccount,
    key: string | null,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const { sessionKey, to, subject, body: text, cc, frozen } = message;
    const quoted = shortSubject(subject);
    const attachedPaths = frozen.files.map((f) => f.path);

    // THE COPIES ARE READ AGAIN, after the yes and before anything is
    // spawned. The staging directory belongs to the user the server runs
    // as, which is the user the agents run as too: what keeps the bytes
    // honest is not the mode of that directory but this check, which turns
    // the window from "the minutes a person spends reading" into "one
    // process start". IT DOES NOT CLOSE IT: that remainder was reproduced,
    // and `/dev/fd/N` does not close it either - this CLI refuses the
    // descriptor twice over, at the path containment check and at the read.
    // The two measures and their exact text are in the header of
    // `outbound-staging.ts`.
    try {
      verifyFrozen(frozen);
    } catch (err) {
      discardStaging(frozen.dir);
      const reason = err instanceof Error ? err.message : String(err);
      if (key) ledger.registry.finish(key, "not_delivered", reason);
      trace(sessionKey, `Invio NON partito (${account.name} a ${to}, oggetto "${quoted}"): ${reason}`);
      return { status: 200, body: { refused: true, reason } };
    }

    let file: string;
    try {
      file = resolveCliPath(
        account.cli,
        account.transport === "exchange" ? "TOPICS_MAIL_EDM_CLI" : "TOPICS_MAIL_CLI",
        { searchDirs: deps.searchDirs },
      );
    } catch (err) {
      if (err instanceof OutboundConfigError) {
        // PAST THE YES. The person confirmed and nothing left: that is the
        // same fact as a CLI exiting non-zero, and OUTBOUND-05 asks for the
        // same line. Without it a confirmed send that never happened exists
        // only in the agent's own message.
        discardStaging(frozen.dir);
        if (key) ledger.registry.finish(key, "delivery_failed", err.message);
        trace(sessionKey, `Invio FALLITO (${account.name} a ${to}, oggetto "${quoted}"): ${err.message}`);
        return { status: 400, body: { error: err.message, code: "outbound_not_configured", variable: err.variable } };
      }
      if (key) ledger.registry.finish(key, "delivery_failed", err instanceof Error ? err.message : String(err));
      throw err;
    }

    const run = await runCli({
      file,
      argv: mailArgv(account, { to, subject, body: text, cc, attachments: attachedPaths }),
      env: childEnv(),
      // THE CHILD RUNS WHERE THE COPIES ARE, and this is not tidiness.
      // Measured on the real `gws` (`+send --dry-run`, nothing sent): an
      // `--attach` whose path resolves OUTSIDE the current directory comes
      // back "resolves to '...' which is outside the current directory",
      // code 400, reason `validationError`. The frozen copies live under
      // `~/.topics` while the server's own cwd is wherever launchd started
      // it, so without this line no confirmed attachment could ever have
      // left - the person said yes and the CLI refused the file.
      //
      // The paths stay ABSOLUTE: `gws` canonicalises them anyway, and a
      // relative name would be one more thing that means something
      // different depending on where the process stands.
      ...(frozen.dir ? { cwd: frozen.dir } : {}),
      timeoutMs: cliTimeoutMs,
    });
    if (run.timedOut) {
      // A CLI killed at its deadline may have sent already: that is `unknown`,
      // not a failure, and the sent folder decides (see `reconcile`). The copies
      // stay, because a mail proven absent goes out again with them.
      const seconds = Math.round(cliTimeoutMs / 1000);
      const reason = `${DEADLINE_DETAIL} ${seconds}s: it may have sent the mail`;
      if (key) {
        ledger.registry.finish(key, "unknown", reason);
        const then = account.transport === "exchange"
          ? "se la trovo la segno come partita, altrimenti non la rimando da solo: questa casella mette la copia negli inviati solo dopo averla spedita"
          : "la rimando solo se non risulta partita";
        trace(sessionKey, `Invio forse partito (${account.name} a ${to}, oggetto "${quoted}"): la CLI non ha risposto entro ${seconds} secondi. Controllo la posta inviata fra poco: ${then}.`);
        // THE CHECK WAITS FOR THE REAL SENDER TO BE GONE. The kill reaches the
        // direct child only, and the `gws` launcher runs the real binary as its
        // own child, which keeps uploading with the pipes inherited. Searched
        // while it still runs, the folder would say absent and the resend
        // would be a double; `drained` settles when the last holder of the
        // pipes exits. One that never exits leaves the row to the next boot.
        const check = () => scheduleReconcile(key, 0, reconcileDelayMs);
        if (run.drained) void run.drained.then(check);
        else check();
      } else {
        discardStaging(frozen.dir);
        trace(sessionKey, `Invio forse partito (${account.name} a ${to}, oggetto "${quoted}"): la CLI non ha risposto entro ${seconds} secondi. Non la rimando da solo.`);
      }
      return { status: 200, body: { unknown: true, reason } };
    }
    // The CLI has read them, whichever way it went: nothing is waiting for
    // these bytes any more.
    discardStaging(frozen.dir);
    const failure = run.exitCode !== 0
      ? `the CLI exited ${run.exitCode}: ${(run.stderr || run.stdout).trim().slice(0, 400)}`
      : "";
    if (failure) {
      // Final for this key: a retry of the same call reads this, it never
      // starts the CLI again.
      if (key) ledger.registry.finish(key, "delivery_failed", failure);
      trace(sessionKey, `Invio FALLITO (${account.name} a ${to}, oggetto "${quoted}"): ${failure}`);
      return { status: 502, body: { error: failure, code: "send_failed" } };
    }
    // THE TRACE SAYS WHAT WAS CONFIRMED, and names it by its fingerprint.
    // It is not a proof of the bytes the CLI read - between the last
    // re-read and the CLI's own `open` there is a whole process start, and
    // an attacker inside this uid can win it (see `outbound-staging.ts`).
    // Writing the short sha is what makes the line CHECKABLE later instead
    // of a claim: the same eight characters the person read in the question.
    const attachedNames = frozen.files.map((f) => `${f.name} (sha256 ${f.shortSha})`).join(", ");
    const traced = trace(sessionKey, `Mail inviata: da ${account.name} a ${to}, oggetto "${quoted}"${attachedNames ? `, allegati confermati: ${attachedNames}` : ""} - riuscito`);
    const messageId = messageIdOf(run.stdout);
    const record: MailSentRecord = { account: account.name, to, subject: quoted, traced, ...(messageId ? { messageId } : {}) };
    if (key) ledger.registry.finish(key, "delivered", JSON.stringify(record));
    return { status: 200, body: { sent: true, ...record } };
  };

  /** The one-line name of a mail on the card: who, to whom, which subject. */
  const named = (m: MailPayload) => `${m.account} a ${m.to}, oggetto "${shortSubject(m.subject)}"`;

  /** Writes `line` on the card only the first time `what` is told for this row. */
  const tellOnce = (key: string, m: MailPayload, what: string, line: string): void => {
    if (ledger.markTold(key, what)) trace(m.sessionKey, line);
  };

  function scheduleReconcile(key: string, attempt: number, ms: number): void {
    schedule(() => {
      void reconcile(key, attempt).catch((error) => console.warn("[outbound] sent-folder check failed:", error));
    }, ms);
  }

  /** What cut the send, as the card reads it: a deadline is not a stop of the server. */
  const cutPhrase = (cutBy: "stop" | "deadline") => (cutBy === "deadline"
    ? "la CLI non aveva risposto in tempo mentre la mail partiva"
    : "il server si era fermato mentre la mail partiva");

  /** Two timers of this process on one key do not search at once; the register guards the rest. */
  const reconciling = new Set<string>();

  /**
   * THE SENT FOLDER DECIDES what a cut send becomes. Only a row still
   * `unknown` and not `settled` is looked at, and every move is a conditional
   * transition of the register, true for one caller only.
   */
  async function reconcile(key: string, attempt: number): Promise<void> {
    if (reconciling.has(key)) return;
    const entry = ledger.reconcilable(key);
    if (!entry) return;
    const { payload: message, createdAtMs, attempts, cutBy } = entry;
    const cut = cutPhrase(cutBy);
    reconciling.add(key);
    try {
      let account: MailAccount;
      let file: string;
      try {
        account = pickAccount(readMailConfig(env), message.account);
        file = resolveCliPath(account.cli, account.transport === "exchange" ? "TOPICS_MAIL_EDM_CLI" : "TOPICS_MAIL_CLI", { searchDirs: deps.searchDirs });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        tellOnce(key, message, "no-account", `Invio forse partito (${named(message)}): ${cut} e non posso controllare la posta inviata (${reason}). Resta in sospeso: riprovo al prossimo avvio, non la rimando senza controllo.`);
        return;
      }
      const result = await reconcileMail({
        account,
        payload: message,
        createdAtMs,
        others: ledger.otherSentMail(key, createdAtMs - SENT_LOOKBACK_MS),
        run: (argv) => runCli({ file, argv, env: childEnv(), timeoutMs: cliTimeoutMs, maxOutputChars: READ_OUTPUT_CHARS }),
      });
      if (result.kind === "found") {
        // Traced before the move, as `sendConfirmed` does, so the record says
        // whether the card got its line; `reconciling` keeps this process to
        // one caller, and nothing else moves an `unknown` mail row.
        const when = cutBy === "deadline" ? "era partita anche se la CLI non aveva risposto in tempo" : "era gia' partita prima del riavvio";
        const traced = trace(message.sessionKey, `Mail ${named(message)}: ${when} (trovata nella posta inviata): non la rimando.`);
        const record: MailSentRecord = { account: account.name, to: message.to, subject: shortSubject(message.subject), traced, messageId: result.id };
        if (ledger.registry.settleFound(key, JSON.stringify(record))) discardStaging(message.frozen.dir);
        return;
      }
      if (result.kind === "absent") {
        if (attempts >= MAIL_SENDS_CAP) {
          if (!ledger.settle(key, "absent after the one resend the server makes by itself")) return;
          discardStaging(message.frozen.dir);
          tellOnce(key, message, "settled", `Mail ${named(message)}: non risulta partita, ma l'ho gia' rimandata una volta e anche quell'invio si e' interrotto (${cut}). Non la rimando ancora da sola: se serve, chiedila di nuovo.`);
          return;
        }
        if (!ledger.registry.resume(key, MAIL_SENDS_CAP)) return;
        trace(message.sessionKey, `Mail ${named(message)}: ${cut} e non risulta partita (non e' nella posta inviata): la rimando.`);
        await sendConfirmed(message, account, key);
        return;
      }
      if (result.kind === "ambiguous" || result.kind === "unproven") {
        if (!ledger.settle(key, result.kind === "ambiguous" ? `ambiguous (${result.why}): ${result.ids.join(", ")}` : result.reason)) return;
        discardStaging(message.frozen.dir);
        const why = result.kind === "ambiguous"
          ? result.why === "other-row"
            ? "dopo la domanda e' partita da Topics un'altra mail con lo stesso oggetto agli stessi destinatari, quindi non so dire se questa sia partita"
            : "dopo la domanda e' partita una mail con lo stesso oggetto agli stessi destinatari ma con un testo diverso"
          : account.transport === "exchange"
            ? "non la trovo negli elementi inviati, ma questa casella ci mette la copia solo dopo averla spedita, quindi puo' essere partita lo stesso"
            : `non posso provare che non sia partita (${result.reason})`;
        tellOnce(key, message, "settled", `Mail ${named(message)}: ${cut} e ${why}. Non la rimando da solo: se non e' arrivata, chiedila di nuovo.`);
        return;
      }
      if (attempt < retryMs.length) {
        scheduleReconcile(key, attempt + 1, retryMs[attempt]);
        return;
      }
      tellOnce(key, message, "exhausted", `Invio forse partito (${named(message)}): ${cut} e non sono riuscito a controllare la posta inviata (${result.reason}). Resta in sospeso: riprovo al prossimo avvio, non la rimando senza controllo.`);
    } finally {
      reconciling.delete(key);
    }
  }

  // BOOT: a mail that was leaving when the last process stopped may be out.
  // Every such row not settled yet is checked against the sent folder after
  // the wait, including one a previous boot scheduled and never reached.
  try {
    const cut = ledger.recoverAtBoot();
    // A quiet copy of the database holds the real primary's cut mails: checking
    // one opens its mailbox, and «not in the sent folder» sends it (MACHINE-27).
    // The rows stay `unknown`, so a later boot without the switch picks them up.
    if (cut.length && !quietSkip("check and resend of the mails cut mid-send")) {
      for (const { key } of cut) scheduleReconcile(key, 0, reconcileDelayMs);
    }
  } catch {
    // A database without the register (a test double, a broken file) has no
    // mail to recover; the routes below still answer.
  }

  // A yes on a question nobody is polling any more (a restart, an agent
  // that stopped) is still a yes to THAT message: the server sends from the row.
  const answerPending = (key: string | null, answer: string): boolean => {
    const message = key ? ledger.registry.payloadOf<MailPayload>(key) : null;
    if (!key || !message) return false;
    const quoted = shortSubject(message.subject);
    const said = answer.trim();
    if (said.toLowerCase() !== CONFIRM_LABEL.toLowerCase()) {
      if (ledger.registry.drop(key, `the person answered "${said}"`)) {
        discardStaging(message.frozen.dir);
        trace(message.sessionKey, `Invio NON partito (${message.account} a ${message.to}, oggetto "${quoted}"): la risposta e' stata "${said}"`);
      }
      return true;
    }
    let account: MailAccount;
    try {
      account = pickAccount(readMailConfig(env), message.account);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (ledger.registry.drop(key, reason)) {
        discardStaging(message.frozen.dir);
        trace(message.sessionKey, `Invio NON partito (${message.account} a ${message.to}, oggetto "${quoted}"): ${reason}`);
      }
      return true;
    }
    if (!ledger.registry.start(key)) return true;
    void sendConfirmed(message, account, key).catch((error) => console.warn("[outbound] send from the register failed:", error));
    return true;
  };
  registerPendingMailAnswer((askId, answer) => answerPending(ledger.pendingByAsk(askId), answer));
  registerMailChatAnswer((sessionKey, toolCallId, questions, answer) => {
    const rows = ledger.rowsByToolCall(sessionKey, toolCallId);
    // An answer with no text is no click on a mail: nothing is closed by it.
    if (!answer) return rows.length ? "empty" : "none";
    const picked = pickChatMailRow(rows, questions);
    if (picked === "none" || picked === "mismatch") return picked;
    // Any state but `pending` was settled already: a late click touches nothing.
    if (picked.row.state !== "pending") return "settled";
    return answerPending(picked.row.key, answer) ? "answered" : "none";
  });

  return { ledger, answerKnown, sendConfirmed };
}
