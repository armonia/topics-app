/**
 * POST and GET `/api/sessions/:sessionKey/command-runs`: Run under a code block
 * of a reply (CMDRUN-05, CMDRUN-06).
 *
 * A PERSON runs a command the agent wrote. No new power: an owner already has
 * a shell (the terminal) and the agent already has `run_command` on the same
 * road; this is that road with another origin. What it adds are the
 * conditions under which the chat offers it, checked again here: a reply of
 * the agent of THIS session, finished, and not cut inside the fence the
 * command is in (a fence still streaming, or left open by Stop, a restart or
 * an error, is drawn closed, and `rm -rf ./build/cache` cut at `rm -rf ./`
 * would run). The
 * command runs where the agent's Bash runs, wakes nobody, and its outcome is
 * kept in `command_runs`. Guests never reach it: the path is outside their
 * allowlist (`lib/grants.ts`), and the role is checked again here.
 *
 * A run started by a person may ask them for the administrator password
 * (CHAT-RUN-06): the question travels with the run in the GET, the answer comes
 * back on `POST …/command-runs/:runId/password`, and neither is kept.
 *
 * The process itself belongs to the registry (`routes/processes.ts`), which
 * hands in the three gestures this needs.
 */
import type { AppContext } from "../types";
import { hasCommandShell } from "../lib/command-process";
import { agentWorkspaceForSession } from "../lib/agent-workspace";
import { insertRun, latestRuns } from "../lib/command-runs";
import { PASSWORD_MAX_CHARS, type Askpass } from "../lib/command-askpass";
import { closeHold, openHold } from "../attention/store";
import { isThisMachine } from "../lib/desktop-handoff";
import { isPersonByInterface, isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import { isViaTunnel } from "../lib/tunnel";
import { topicSubject } from "../../shared/attention";
import type { PasswordPrompt } from "../../shared/command-runs";
import { isCommandCut } from "../../shared/cut-fence";
import { decodeCol } from "../../shared/message-blob";

export interface CommandRunRegistry {
  /** Start `command` as a person's run; null when there is no POSIX shell. */
  start(o: { cwd: string; command: string; sessionKey: string; topicId: string | null; onPassword?: (runId: string, prompt: PasswordPrompt | null) => void }): { processId: string; startedAt: string } | null;
  /** Where the registry stands with a run: still running, ended (its row is closed now), or no longer known. */
  reconcile(runId: string): "running" | "ended" | "gone";
  /** Close the row of a run the registry no longer has, from what its exit file and its log still say. */
  closeLost(runId: string, startedAt: string): void;
  /** Stop a run the registry has. */
  kill(runId: string): void;
  /** The password channel of a run, while it has one. */
  askpassOf(runId: string): Askpass | null;
  /** The person refused the password: the run ends, saying so. */
  cancelPassword(runId: string): void;
}

/** The texts of a reply as the chat draws them: its content and the text blocks of its timeline. */
function replyTexts(msg: { content: unknown; blocks: unknown }): string[] {
  const texts = [decodeCol(msg.content) ?? ""];
  try {
    const blocks: unknown = JSON.parse(decodeCol(msg.blocks) ?? "null");
    if (Array.isArray(blocks)) {
      for (const b of blocks as Array<{ kind?: unknown; text?: unknown }>) {
        if (b?.kind === "text" && typeof b.text === "string") texts.push(b.text);
      }
    }
  } catch {
    // Unreadable blocks: the content alone is read, as the chat would draw it.
  }
  return texts;
}

/**
 * Is the request from the server's own computer? A forwarded one is not: a
 * proxy on this machine would otherwise lend its loopback address to anybody.
 */
function fromServerComputer(req: Request, ip: string | null): boolean {
  return !isViaTunnel(req) && !req.headers.has("x-forwarded-for") && !req.headers.has("forwarded") && isThisMachine(ip);
}

/** From elsewhere the password travels only encrypted; a page served over http says so in its Origin. */
function isEncrypted(req: Request, url: URL): boolean {
  const origin = req.headers.get("origin") ?? "";
  if (origin.startsWith("http://")) return false;
  return url.protocol === "https:" || origin.startsWith("https://") || req.headers.get("x-forwarded-proto") === "https";
}

const NO_SHELL = { error: "Running a command needs a POSIX shell, and this system has none", code: "no_shell" };

export function createCommandRunsRoute(ctx: AppContext, registry: CommandRunRegistry) {
  const { json } = ctx;
  /**
   * The answer to the password field. The owner only, never an agent; from a
   * device other than the server's computer, encrypted and signed by the person.
   */
  async function answerPassword(req: Request, url: URL, sessionKey: string, runId: string): Promise<Response> {
    if (ctx.requestIdentity?.(req)?.role === "guest") return json({ error: "guest_forbidden", code: "guest_forbidden" }, 403);
    if (!isPersonByInterface(req, ctx.db)) return json(personOnlyBody("The administrator password"), 403);
    if (!fromServerComputer(req, ctx.requestIp?.(req) ?? null)) {
      if (!isEncrypted(req, url)) return json({ error: "The password travels only over an encrypted connection", code: "insecure_connection" }, 403);
      // Before the body is read: the signature covers it.
      if (!(await isVerifiedPerson(req, ctx.db))) return json(personOnlyBody("The administrator password"), 403);
    }
    let body: { promptId?: unknown; password?: unknown; cancel?: unknown } | null;
    // Never echo a parse error: it would quote the body.
    try { body = await req.json(); } catch { body = null; }
    const promptId = typeof body?.promptId === "string" ? body.promptId : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const cancel = body?.cancel === true;
    if (!promptId || (!cancel && (!password || password.length > PASSWORD_MAX_CHARS || /[\n\r\0]/.test(password)))) {
      return json({ error: "promptId and a one-line password (or cancel) are required", code: "bad_request" }, 400);
    }
    const owned = ctx.db.query("SELECT 1 FROM command_runs WHERE id = ? AND session_key = ? AND status = 'running'").get(runId, sessionKey);
    const askpass = owned ? registry.askpassOf(runId) : null;
    const gone = () => json({ error: "This command is no longer asking for a password", code: "prompt_gone" }, 409);
    if (!askpass) return gone();
    if (cancel) {
      if (!askpass.isOpen(promptId)) return gone();
      registry.cancelPassword(runId);
    } else if (!askpass.answer(promptId, password)) return gone();
    return json({ ok: true });
  }

  /** The question appeared, changed or left: the chat rereads its runs, and the column shows the sign. */
  function announcePassword(sessionKey: string, messageId: string, topicId: string | null) {
    return (runId: string, prompt: PasswordPrompt | null) => {
      if (topicId) {
        if (prompt?.phase === "asking") openHold(topicSubject(topicId), `sudo:${runId}`, { kind: "question", id: `sudo:${prompt.id}`, text: prompt.command });
        else closeHold(topicSubject(topicId), `sudo:${runId}`);
      }
      // Not once the run is over: its own closing frame says how it ended.
      if (ctx.db.query("SELECT 1 FROM command_runs WHERE id = ? AND status = 'running'").get(runId)) {
        ctx.broadcastToAll({ type: "command-run:updated", sessionKey, messageId, runId, status: "running" });
      }
    };
  }

  return async function commandRunsRoute(req: Request, url: URL, pathname: string, method: string): Promise<Response | null> {
    const answer = method === "POST" && pathname.match(/^\/api\/sessions\/([^/]+)\/command-runs\/([^/]+)\/password$/);
    if (answer) return answerPassword(req, url, decodeURIComponent(answer[1]!), decodeURIComponent(answer[2]!));
    const m = (method === "POST" || method === "GET") && pathname.match(/^\/api\/sessions\/([^/]+)\/command-runs$/);
    if (!m) return null;
    if (ctx.requestIdentity?.(req)?.role === "guest") return json({ error: "guest_forbidden", code: "guest_forbidden" }, 403);
    const sessionKey = decodeURIComponent(m[1]!);

    if (method === "GET") {
      const messageId = url.searchParams.get("messageId") ?? "";
      if (!messageId) return json({ error: "messageId is required" }, 400);
      // A run still `running` whose process the registry no longer has (killed
      // with the server, never re-adopted, or dropped from its recent rows):
      // not running forever. Its exit file, when still there, says how and
      // when it ended; without one it is unknown, ended at the last moment it
      // is known to have lived (`closeLostRun`), not when this GET noticed it.
      for (const run of latestRuns(ctx.db, sessionKey, messageId)) {
        if (run.status === "running" && registry.reconcile(run.runId) === "gone") registry.closeLost(run.runId, run.startedAt);
      }
      return json({
        runs: latestRuns(ctx.db, sessionKey, messageId).map((run) => {
          const password = run.status === "running" ? registry.askpassOf(run.runId)?.prompt() : null;
          return password ? { ...run, password } : run;
        }),
      });
    }

    if (!hasCommandShell()) return json(NO_SHELL, 501);
    let body: { command?: unknown; blockKey?: unknown; messageId?: unknown } | null;
    try { body = await req.json(); } catch { body = null; }
    const command = typeof body?.command === "string" ? body.command : "";
    if (!command.trim()) return json({ error: "command (non-empty string) is required" }, 400);
    const blockKey = body?.blockKey;
    if (typeof blockKey !== "number" || !Number.isSafeInteger(blockKey) || blockKey < 0) return json({ error: "blockKey (non-negative integer) is required" }, 400);
    const messageId = typeof body?.messageId === "string" ? body.messageId : "";
    const msg = messageId
      ? ctx.db.query("SELECT session_key, role, partial, content, blocks FROM messages WHERE id = ?").get(messageId) as { session_key: string; role: string; partial: number | null; content: unknown; blocks: unknown } | null
      : null;
    if (!msg || msg.session_key !== sessionKey || msg.role !== "assistant") return json({ error: "No reply of the agent with this id in this session", code: "message_not_found" }, 404);
    if (msg.partial) return json({ error: "The reply is still being written", code: "message_partial" }, 409);
    if (isCommandCut(command, replyTexts(msg))) return json({ error: "The command was cut off inside its code block", code: "command_cut" }, 409);

    const cwd = agentWorkspaceForSession(sessionKey);
    try {
      const topicId = ctx.getTopicBySessionKey(sessionKey)?.id ?? null;
      // Only a click of the person's gets a password channel: a request carrying an agent's credential runs without.
      const onPassword = isPersonByInterface(req, ctx.db) ? announcePassword(sessionKey, messageId, topicId) : undefined;
      const started = registry.start({ cwd, command, sessionKey, topicId, ...(onPassword ? { onPassword } : {}) });
      if (!started) return json(NO_SHELL, 501);
      // Synchronously after the spawn: the process cannot have closed its row before the row exists.
      try {
        insertRun(ctx.db, {
          id: started.processId, sessionKey, messageId, blockKey, command, cwd, startedAt: started.startedAt,
          authorDeviceId: ctx.requestIdentity?.(req)?.deviceId ?? null,
        });
      } catch (err) {
        // No row, no run: a command nobody can see under its block is not left running.
        registry.kill(started.processId);
        throw err;
      }
      ctx.broadcastToAll({ type: "command-run:updated", sessionKey, messageId, runId: started.processId, status: "running" });
      return json({ runId: started.processId, processId: started.processId, cwd, startedAt: started.startedAt });
    } catch (err) {
      return json({ error: `Failed to spawn: ${err instanceof Error ? err.message : String(err)}` }, 500);
    }
  };
}
