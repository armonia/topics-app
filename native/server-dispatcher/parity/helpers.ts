/** Parity cases of the self-contained helpers. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as support from "../../../server/services/task-dispatcher-support";
import * as free from "../../../server/services/task-dispatcher-free";
import * as delegated from "../../../server/services/task-dispatcher-delegated";
import * as spend from "../../../server/services/task-dispatcher-spend-cap";
import * as carry from "../../../server/services/task-dispatcher-carryover";
import * as empty from "../../../server/services/task-dispatcher-remote-node-empty";
import { languageDirective } from "../../../server/lib/topics-agent-prompt";
import { clockHM, dayOf, deviceTimeZone } from "../../../server/lib/device-time-zone";
import { resolveOutputLanguage } from "../../../server/services/app-settings";
import { countFreeGateRejections, freeRouteVerdict, isFreeAutoSelection, isFreeTaskModel } from "../../../shared/free-models";
import { costTokens } from "../../../shared/token-cost";
import { isThreadSpeech, pendingQuestionComment } from "../../../shared/board";
import { calculateCostWithCache, modelPrice } from "../../../scripts/lib/usage/pricing";
import { reopenedByMainRed } from "../../../server/services/red-bounce";
import { namesMacOnlyPaths } from "../../../server/services/dispatch-overflow";
import { missingCapabilities } from "../../../server/services/machine-capabilities";
import type { Driver } from "../driver";

/** What crosses the pipe: `undefined` keys dropped, as the Rust side writes them. */
const wire = <T>(value: T): T => (value === undefined ? null : JSON.parse(JSON.stringify(value))) as T;

export function helperCases(driver: Driver): void {
  const same = async (fn: string, args: unknown, expected: unknown) => {
    expect({ args, out: await driver.call(fn, args) }).toEqual({ args, out: wire(expected) });
  };

  describe("support", () => {
    test("constants", async () => {
      const got = await driver.call("support.constants") as Record<string, unknown>;
      for (const [name, value] of Object.entries(got)) {
        const bun = (support as Record<string, unknown>)[name];
        expect({ name, value }).toEqual({ name, value: bun instanceof Set ? [...bun] : wire(bun) });
      }
      const exported = Object.entries(support).filter(([, v]) => typeof v !== "function").map(([k]) => k);
      expect(exported.filter((k) => !(k in got))).toEqual([]);
    });

    test("summarizeToolInput", async () => {
      const names = ["Bash", "BASH", "bash2", "Edit", "Write", "Read", "NotebookEdit", "MultiEdit", "Grep", "Glob", "WebSearch", "WebFetch", "Task", "Agent", "other", ""];
      const inputs: unknown[] = [
        null, 0, 1, true, false, "", "   ", "  a \n\t b  ", "x".repeat(250), "é€ ".repeat(120), "a\u00a0\u2028\ufeffb", "a\u0085b", "a\u180eb",
        [], ["", "  ", "first  one"], [1, 2], {}, { command: "ls  -la", description: "list" }, { command: "   ", description: "list" },
        { command: 3, file_path: "/a" }, { path: "p", file_path: "f", notebook_path: "n" }, { pattern: "x", query: "q", url: "u" },
        { url: "u" }, { description: "d", prompt: "p" }, { prompt: "p" }, { zzz: "last resort", a: "second" }, { b: "  ", "10": "ten", "2": "two", a: "a" },
        { n: 1, o: { s: "nested" } },
      ];
      for (const name of names) for (const input of inputs) await same("support.summarizeToolInput", { name, input }, support.summarizeToolInput(name, input));
      // A cut through a surrogate pair: Rust cannot hold the lone half.
      const split = "x".repeat(199) + "\u{1F600}tail";
      await same("support.summarizeToolInput", { name: "x", input: split }, support.summarizeToolInput("x", split)!.toWellFormed());
    });

    test("thread notes about empty reviews", async () => {
      const note = support.EMPTY_REVIEW_NOTE;
      const c = (author: string, content: string) => ({ author, content });
      const threads = [
        [], [c("system", note)], [c("system", `${note} (evitato: codex)`)], [c("system", `${note} (evitato:  claude `)], [c("system", `${note} (evitato: )`)],
        [c("system", `${note} (evitato: a)`), c("user", "go"), c("system", note)], [c("system", `${note} (evitato: a)`), c("system", `${note} (evitato: b)`)],
        [c("system", `x ${note}`), c("agent:1", `${note} (evitato: z) (evitato: y)`)], [c("system", note), c("user", "stop")],
      ];
      for (const comments of threads) {
        await same("support.emptyReviewRounds", { comments }, support.emptyReviewRounds(comments));
        await same("support.emptyReviewAvoidedProvider", { comments }, support.emptyReviewAvoidedProvider(comments));
      }
    });

    test("holdKey, rotateFrom, describeIntruders, longCommandsRule, isMirrorCard", async () => {
      for (const kind of [null, "resources", "plan", "spend"] as const) {
        for (const reason of [null, "", "Memoria: 5.9 GB su 16,0 e 1.2.3", "no figures", "v2 . 3, 4."]) {
          for (const floor of [null, "memory", "disk"] as const) {
            await same("support.holdKey", { kind, reason, floor }, support.holdKey(kind as never, reason, floor as never));
          }
        }
      }
      for (const items of [[], [1], [1, 2, 3, 4, 5]]) {
        for (const cursor of [0, 1, 4, 5, 13, -1, -7]) await same("support.rotateFrom", { items, cursor }, support.rotateFrom(items, cursor));
      }
      const a = { cwd: "/r", branch: "b" }, z = { cwd: "/s", branch: null };
      for (const intruders of [[], [a], [z], [{ cwd: "/t", branch: "" }], [a, z], [z, a, a]]) {
        await same("support.describeIntruders", { intruders }, support.describeIntruders(intruders));
      }
      for (const platform of ["darwin", "linux", "win32"] as const) await same("support.longCommandsRule", { platform }, support.longCommandsRule(platform));
      for (const task of [null, {}, { claudeTaskId: null }, { claudeTaskId: "" }, { claudeTaskId: "node-run:1" }, { claudeTaskId: "x node-run:" }]) {
        await same("support.isMirrorCard", { task }, support.isMirrorCard(task));
      }
    });

    test("parkedEdgeEvent", async () => {
      for (const task of [{ id: "t", projectId: "p" }, { id: "t", projectId: "p", text: "" }, { id: "t", projectId: "p", text: "Fix" }, { id: "t", projectId: "p", text: null }]) {
        for (const requeue of [true, false]) {
          for (const reason of [undefined, "", "why"]) {
            for (const parkState of [undefined, null, "blocked", "failed", "waited_out", "other"]) {
              await same("support.parkedEdgeEvent", { task, requeue, reason, parkState }, support.parkedEdgeEvent(task, { requeue, reason, parkState }));
            }
          }
        }
      }
    });

    test("clock and language sentences", async () => {
      const directives = { auto: languageDirective("auto"), it: languageDirective("it"), en: languageDirective("en"), global: languageDirective() };
      const outputLanguage = resolveOutputLanguage();
      for (const lang of [undefined, "auto", "it", "en"] as const) await same("support.rolePrompt", { lang, directives }, support.rolePrompt(lang));
      for (const language of [undefined, "", "  IT ", "en", "auto", "inherit", "fr", "\u00a0en\ufeff"]) {
        await same("support.boardLanguage", { language, outputLanguage }, support.boardLanguage({ language }));
      }
      const now = 1_800_000_000_000, zone = deviceTimeZone();
      await same("support.userClockLine", { zone, day: dayOf(now, zone), clock: clockHM(now, zone) }, support.userClockLine(now));
      const line = await driver.call("support.dispatcherLogLine", { message: "held" }) as string;
      expect(line).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[dispatcher\] held$/);
    });
  });

  describe("free", () => {
    test("resolveFreeSelection", async () => {
      const values = [undefined, null, "", "claude:opus", "free:auto", " free:auto ", "free-auto", "jcode:free-auto", "jcode:free-auto:nim-nemotron-ultra", "free-x", "jcode:gpt"];
      const texts = ["traduci le stringhe", "merge the branch", "fai una cosa"];
      for (const model of values) {
        for (const boardModel of values) {
          for (const text of texts) {
            for (const providerThrows of [false, true]) {
              const task = { projectId: "proj", text, description: null, model };
              const comments: Array<{ content: string }> = [];
              const asked: unknown[] = [];
              const result = free.resolveFreeSelection({
                task, boardModel, boardPath: "/w/app", comments,
                resolveProvider: (value) => { asked.push(["resolveProvider", value]); if (providerThrows) throw new Error("no"); },
              });
              const all = [model, boardModel].filter((v): v is string => typeof v === "string");
              const rules = {
                autoValues: all.filter(isFreeAutoSelection),
                freeValues: all.filter(isFreeTaskModel),
                verdict: freeRouteVerdict({ board: { id: "proj", path: "/w/app" }, text, description: null, gateRejections: countFreeGateRejections(comments) }),
                providerThrows,
              };
              await same("free.resolveFreeSelection", { task, boardModel, boardPath: "/w/app", comments, rules }, { result, calls: asked });
            }
          }
        }
      }
    });
  });

  describe("delegated", () => {
    test("effectiveDelegatedSettings", async () => {
      const efforts = ["low", "medium", "high", "xhigh", "max", "ultra", "auto", ""];
      for (const boardEffort of efforts) {
        for (const effort of efforts) {
          for (const [timeoutMin, maxDurationMinutes] of [[10, 30], [30, 10], [5, 5], [1.5, 2]]) {
            const settings = { timeoutMin, effort: boardEffort, model: "board", keep: [1] };
            const policy = { effort, maxDurationMinutes, model: "policy" };
            await same("delegated.effectiveDelegatedSettings", { settings, policy }, delegated.effectiveDelegatedSettings(settings, policy as never));
          }
        }
      }
    });

    test("runWithDelegatedDeadline", async () => {
      const cases: Array<{ policy: string; deadlineAt?: number; noAbort?: boolean; runMs?: number; heldUntil?: number }> = [
        { policy: "none", runMs: 1 }, { policy: "null", runMs: 1 }, { policy: "granted", noAbort: true, deadlineAt: 100, runMs: 1 },
        { policy: "granted", runMs: 1 }, { policy: "granted", deadlineAt: -5, runMs: 1 }, { policy: "granted", deadlineAt: 5_000, runMs: 1 },
        { policy: "granted", deadlineAt: 30 }, { policy: "granted", deadlineAt: 30, heldUntil: 100 },
      ];
      for (const c of cases) {
        const started = Date.now();
        const clock = () => Date.now() - started;
        let aborts = 0;
        let expected: unknown;
        try {
          const out = await delegated.runWithDelegatedDeadline({
            resolvePolicy: () => (c.policy === "none" ? undefined : c.policy === "null" ? null : ({} as never)),
            persistedDeadlineAt: c.deadlineAt,
            sessionKey: "s",
            clock,
            abortTurn: c.noAbort ? undefined : async () => { aborts += 1; },
            run: () => new Promise((resolve) => { if (c.runMs !== undefined) setTimeout(() => resolve({ end: "end_turn" } as never), c.runMs); }),
            isHumanHold: () => clock() < (c.heldUntil ?? 0),
          });
          expected = { out, aborts };
        } catch (err) {
          expected = { thrown: (err as Error).message };
        }
        await same("delegated.runWithDelegatedDeadline", c, expected);
      }
    }, 30_000);
  });

  describe("spend_cap", () => {
    test("usd and the per-card cap", async () => {
      const cents = [0, 1, -1, 0.4, 0.5, 1.5, 12.5, 37.5, 62.5, 87.5, -12.5, -0.1, 100.5, 101.5, 1234.5, 256_900, 3_559, 99.999, 1e9 + 0.5, 1e23];
      for (let i = 0; i < 400; i++) cents.push(i * 12.5, i / 7, i + 0.5);
      for (const c of cents) await same("spend_cap.usd", { cents: c }, spend.usd(c));
      for (const spent of [undefined, null, -1, 0, 1, 99, 100, 101]) {
        for (const cap of [-1, 0, 1, 100]) {
          await same("spend_cap.overTaskSpendCap", { spent, cap }, spend.overTaskSpendCap(spent, cap));
          await same("spend_cap.taskSpendMessage", { spent, cap }, spend.taskSpendMessage(spent, cap));
        }
      }
    });

    test("one brake across changing readings", async () => {
      const caps = { perTaskCents: 100, perDayCents: 1000 };
      const boom = { throw: "x" };
      const steps = [
        { caps: { perTaskCents: 0, perDayCents: 0 }, spent: 9999, clearsAt: 5, cardCents: 500 },
        { caps, spent: 999, clearsAt: 5, cardCents: 99 },
        { caps, spent: 1000, clearsAt: 5, cardCents: 100 },
        { caps, spent: 2000, clearsAt: null, cardCents: null },
        { caps, spent: boom, clearsAt: 5, cardCents: 200 },
        { caps, spent: 2000, clearsAt: boom, cardCents: 0 },
        { caps, spent: 10, clearsAt: 5 },
        { caps, spent: 1001, clearsAt: 7 },
        { caps: boom, spent: 1001, clearsAt: 7, cardCents: 500 },
        { caps, spent: 1001, clearsAt: 7 },
      ];
      const throwing = <T>(v: T) => { if (v && typeof v === "object" && "throw" in v) throw new Error("x"); return v; };
      let step = steps[0]!;
      const calls: unknown[] = [];
      const brake = spend.createSpendBrake({
        getSpendCaps: () => throwing(step.caps) as never,
        spent24hCents: () => throwing(step.spent) as number,
        clearsAtMs: () => throwing(step.clearsAt) as number | null,
        log: (m) => calls.push(["log", m]),
      });
      const results = steps.map((next) => {
        step = next;
        return { caps: brake.caps(), stop: brake.dayStop(), block: brake.dayBlock(), task: brake.taskBlock((next as { cardCents?: number }).cardCents) };
      });
      await same("spend_cap.brake", { steps }, { results, calls });
    });

    test("bookSessionCost", async () => {
      const usage = (k: number, extra: object = {}) => ({
        inputTokens: 1000 * k, outputTokens: 700 * k, cacheWriteTokens: 5000 * k, cacheWrite1hTokens: 3000 * k,
        cacheReadTokens: 90_000 * k, billableTokens: 6700 * k, ...extra,
      });
      const readings = [usage(1), usage(40), usage(0), usage(40, { costUsd: 1.234 }), usage(2, { costUsd: 0.1 }), { ...usage(3), cacheWriteTokens: 10, cacheWrite1hTokens: 9000 }];
      for (const model of [null, "", "claude-sonnet-4-5", "claude-opus-4-1", "nobody-knows-this"]) {
        for (const offset of [usage(0), usage(2), usage(0, { costUsd: 0.5 })]) {
          for (const reading of readings) {
            for (const start of [0, 250]) {
              const ledger = { offset, tokens: 0, cacheRead: 0, costCents: start, unpricedCostTokens: start, model };
              const bun = structuredClone(ledger);
              spend.bookSessionCost(bun as never, reading as never);
              // The fake records what Rust asks of the price list; its answer is Bun's price of those very parts.
              const hasPrice = !!model && !!modelPrice(model);
              const probe = await driver.call("spend_cap.bookSessionCost", { ledger, reading, hasPrice }) as { calls: any[] };
              const asked = probe.calls[0];
              const dollars = asked && "model" in asked ? calculateCostWithCache(asked) : 0;
              const tokens = asked && !("model" in asked) ? costTokens(asked) : 0;
              const got = await driver.call("spend_cap.bookSessionCost", { ledger, reading, hasPrice, dollars, tokens }) as Record<string, unknown>;
              expect({ model, offset, reading, start, cents: got.costCents, unpriced: got.unpricedCostTokens })
                .toEqual({ model, offset, reading, start, cents: bun.costCents, unpriced: bun.unpricedCostTokens });
            }
          }
        }
      }
    });
  });

  describe("carryover", () => {
    const base = { pendingOp: null, landed: false, base: "main" };

    test("facts, refs and notes", async () => {
      const lines = Array.from({ length: 33 }, (_, i) => ` M f${i}`);
      for (const patch of [{}, { error: "boom" }, { error: "" }, { pendingOp: "rebase" }, { landed: true }, { landed: true, uncommitted: [] },
        { landed: true, uncommitted: lines, worktreePath: "/w" }, { landed: true, uncommitted: [" M a"], worktreePath: null }, { base: null }, { base: "" }, { base: "dev" }]) {
        const facts = { ...base, ...patch };
        await same("carryover.resumeBlockReason", { facts, baseBranch: "main" }, carry.resumeBlockReason(facts, "main"));
      }
      for (const ref of [null, "", "main", "origin/main", "refs/heads/dev", "refs/remotes/origin/x/y", "refs/topics/carried", "abcdef0", "ABCDEF0", "abcdef", "a".repeat(41), "topics/attempt", "origin/topics/a", "origin/", "origin/origin/m"]) {
        await same("carryover.normalizeBaseRef", { ref }, carry.normalizeBaseRef(ref));
      }
      for (const uncommitted of [[], [" M a", "?? b"], lines]) {
        await same("carryover.carryOverKickoffNote", { branch: "topics/x", uncommitted }, carry.carryOverKickoffNote("topics/x", uncommitted));
      }
      for (const files of [[], ["a"], ["a", "b c"]]) await same("carryover.mergeConflictNote", { branch: "b", baseBranch: "main", files }, carry.mergeConflictNote("b", "main", files));
      await same("carryover.freshStartKickoffNote", { reason: "r" }, carry.freshStartKickoffNote("r"));
    });

    const attempt = (idx: number, patch: object = {}) => ({ idx, state: "done", worktreeId: `w${idx}`, branch: `b${idx}`, topicId: `topic-${idx}-long-id`, ...patch });

    test("previous and live attempts, deferred launches", async () => {
      for (const attempts of [[], [attempt(1), attempt(3), attempt(2)], [attempt(1), attempt(2, { state: "discarded" })], [attempt(1, { worktreeId: null }), attempt(0, { worktreeId: "" })]]) {
        await same("carryover.previousAttemptWithWorktree", { attempts }, carry.previousAttemptWithWorktree(attempts as never)?.idx ?? null);
      }
      const running = [attempt(1, { state: "running", topicId: null }), attempt(2, { state: "running", topicId: "abcdefghij" }), attempt(3, { state: "running", topicId: "12345678zz" })];
      for (const busy of [[], ["topic:abcdefgh"], ["topic:12345678"], ["topic:abcdefgh", "topic:12345678"]]) {
        for (const throwing of [[], ["topic:abcdefgh"]]) {
          const isBusy = (k: string) => { if ((throwing as string[]).includes(k)) throw new Error("?"); return (busy as string[]).includes(k); };
          await same("carryover.liveAttemptSession", { attempts: running, busy, throwing }, carry.liveAttemptSession(running as never, isBusy));
        }
      }
      await same("carryover.liveAttemptSession", { attempts: running, noProbe: true }, carry.liveAttemptSession(running as never));
      for (const reused of [true, false]) {
        for (const revived of [undefined, true, false]) {
          const cleaned: string[] = [];
          await carry.releaseDeferredWorktree({ worktreeId: "w", carriedBranch: null, reused, revived }, async (id) => { cleaned.push(id); });
          await same("carryover.releaseDeferredWorktree", { worktreeId: "w", reused, revived }, cleaned[0] ?? null);
        }
      }
    });

    test("resolveCarriedWorktree", async () => {
      const live = { ...base, uncommitted: [" M a"], worktreePath: "/w", worktreeGone: false };
      const worlds: Array<Record<string, any>> = [
        { attempts: null }, { attempts: [] }, { attempts: { throw: "db" } }, { attempts: [attempt(1)], noProbe: true },
        ...[null, { throw: "git" }, live, { ...live, uncommitted: undefined }, { ...live, landed: true }, { ...base, error: "x" }, { ...live, worktreeGone: true }]
          .flatMap((probe) => ["reg", null, "", { throw: "row" }].flatMap((registered) =>
            [null, { worktreeId: "rv", mergeConflict: ["a"] }, { throw: "revive" }].map((revive) => ({ attempts: [attempt(1), attempt(2)], probe, registered, revive })))),
        { attempts: [attempt(1, { branch: null })], registered: null, probe: live },
        { attempts: [], created: { throw: "disk full" } },
      ];
      const inputs = [
        {}, { baseBranch: "dev", publishedOnly: true }, { baseBranch: "" }, { landingState: "landed" }, { landingState: "queued", landIntent: "merge" },
      ];
      const throwing = (v: any) => { if (v && typeof v === "object" && "throw" in v) throw new Error(v.throw); return v; };
      for (const world of worlds) {
        for (const input of inputs) {
          const calls: unknown[] = [];
          let expected: unknown, error: string | undefined;
          try {
            const carried = await carry.resolveCarriedWorktree({
              taskId: "t", projectStoreId: "p", baseBranch: (input as any).baseBranch, publishedOnly: (input as any).publishedOnly,
              landing: input as never,
              attempts: world.attempts === null ? undefined : ({ list: () => throwing(world.attempts) } as never),
              createWorktree: async (p, opts) => { calls.push(["createWorktree", p, opts?.baseBranch ?? null, !!opts?.publishedOnly]); return throwing(world.created) ?? "new"; },
              worktreeBranch: () => throwing(world.registered) ?? null,
              resumeProbe: world.noProbe ? undefined : (ref) => { calls.push(["resumeProbe", ref.projectStoreId, ref.worktreeId, ref.branch, ref.baseBranch]); return throwing(world.probe) ?? null; },
              reviveWorktree: world.revive ? async (p, branch, o) => { calls.push(["reviveWorktree", p, branch, o.baseBranch]); return throwing(world.revive); } : undefined,
              log: (m) => calls.push(["log", m]),
            });
            expected = { carried, calls };
          } catch (err) {
            error = (err as Error).message;
          }
          const args = { taskId: "t", projectStoreId: "p", ...input, world };
          if (error !== undefined) expect(await driver.ask("carryover.resolveCarriedWorktree", args)).toEqual({ err: error });
          else await same("carryover.resolveCarriedWorktree", args, expected);
        }
      }
    });

    test("probeResumeGit on a real repository", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "carry-")));
      afterAll(() => rmSync(root, { recursive: true, force: true }));
      const repo = join(root, "repo"), origin = join(root, "origin.git");
      const git = (cwd: string, ...args: string[]) => {
        const r = Bun.spawnSync(["git", "-c", "user.email=a@b", "-c", "user.name=a", ...args], { cwd });
        if (r.exitCode !== 0 && args[0] !== "merge") throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
        return r.stdout.toString().trim();
      };
      const commit = (cwd: string, file: string, content: string) => {
        writeFileSync(join(cwd, file), content);
        git(cwd, "add", "-A");
        git(cwd, "commit", "-qm", file);
      };
      mkdirSync(repo);
      git(root, "init", "-q", "--bare", "-b", "main", origin);
      git(repo, "init", "-q", "-b", "main");
      commit(repo, "a", "1\n");
      git(repo, "remote", "add", "origin", origin);
      git(repo, "push", "-q", "origin", "main");
      const born = git(repo, "rev-parse", "HEAD");
      const branch = (name: string, from: string, file: string, content: string) => {
        git(repo, "checkout", "-q", "-b", name, from);
        commit(repo, file, content);
        git(repo, "checkout", "-q", "main");
      };
      branch("work", "main", "w", "w\n");
      branch("merged", "main", "m", "m\n");
      branch("squashed", "main", "s", "s\n");
      branch("clash", "main", "a", "branch\n");
      branch("parent", "main", "p", "p\n");
      branch("child", "parent", "c", "c\n");
      git(repo, "merge", "-q", "--no-ff", "-m", "merge", "merged");
      git(repo, "merge", "-q", "--squash", "squashed");
      git(repo, "commit", "-qm", "squash");
      commit(repo, "a", "main\n");
      git(repo, "push", "-q", "origin", "main");
      const tree = join(root, "tree"), stuck = join(root, "stuck");
      git(repo, "worktree", "add", "-q", tree, "work");
      writeFileSync(join(tree, "dirty"), "x");
      git(repo, "worktree", "add", "-q", stuck, "clash");
      git(stuck, "merge", "main");

      const cases = [
        ...["work", "merged", "squashed", "clash", "parent", "child", "missing"].flatMap((b) =>
          [null, "main", "origin/main", born, "refs/topics/x", "dev", "0000000"].map((recordedBase) => ({ worktreePath: null, branch: b, baseBranch: "main", recordedBase }))),
        { worktreePath: tree, branch: "work", baseBranch: "main", recordedBase: "main" },
        { worktreePath: stuck, branch: "clash", baseBranch: "main", recordedBase: null },
        { worktreePath: join(root, "gone"), branch: "work", baseBranch: "main", recordedBase: "main" },
        { worktreePath: root, branch: "work", baseBranch: "main", recordedBase: "main" },
        { worktreePath: null, branch: "work", baseBranch: "nowhere", recordedBase: null },
      ];
      for (const c of cases) {
        const args = { repoPath: repo, ...c };
        await same("carryover.probeResumeGit", args, await carry.probeResumeGit(args));
      }
    }, 120_000);
  });

  describe("remote_node_empty", () => {
    const say = (author: string, content: string, kind?: string) => ({ author, content, kind });
    const speech = <T extends { author: string; content: string }>(comments: T[]) => comments.map((c) => ({ ...c, speech: isThreadSpeech(c as never) }));
    const words = [
      "serve il mac", "Serve un nodo macOS.", "serve macos", "richiede mac", "Richiede il Mac", "nessun browser", "senza browser", "non ha un browser",
      "NO BROWSER here", "needs a Mac", "requires the macos", "macOS only", "serve il macchinista", "usa il mac", "needs a machine", "", "!!!",
      "Ho rifatto i controlli: İl K è uguale, 12:30:05 " + "parola ".repeat(40),
    ];
    const threads = [
      [], ...words.map((w) => [say("agent:1", w)]),
      [say("agent:1", "no browser"), say("agent:1", "ok")], [say("agent:1", "no browser"), say("system", "x"), say("user", "needs mac")],
      [say("agent:1", "no browser", "status"), say("agent:1", "fine", "service")], [say("user", "serve il mac")], [say("user", "rifai"), say("system", "y")],
    ];

    test("agent words and requires", async () => {
      for (const thread of threads) {
        const world = { comments: speech(thread) };
        await same("remote_node_empty.agentSaysNeedsMac", { world }, empty.agentSaysNeedsMac(thread));
        await same("remote_node_empty.emptyRunBlock", { world }, empty.emptyRunBlock(thread));
      }
      for (const card of [null, [], ["os:linux", "tool:gh"], ["secret:z", "tool:gh"]]) {
        for (const node of [[], ["os:macos"], ["tool:gh", "tool:a"], ["os:macos", "os:macos"]]) {
          await same("remote_node_empty.mergeRequires", { card, node }, empty.mergeRequires(card, node));
        }
      }
    });

    const thrower = (v: any) => { if (v && typeof v === "object" && "throw" in v) throw new Error(v.throw); return v; };

    /** Bun's side of a scripted world; fills in what the real predicates say about it. */
    function bunDeps(task: any, world: Record<string, any>, node: any) {
      const calls: unknown[] = [];
      const fails = (name: string) => { if (world.throws?.includes(name)) throw new Error(`${name} failed`); };
      const comments = speech(world.comments ?? []);
      Object.assign(world, {
        comments,
        pendingQuestion: !!pendingQuestionComment(comments as never),
        reopenedByMainRed: reopenedByMainRed(comments as never),
        macOnly: namesMacOnlyPaths({ text: task.text, description: task.description ?? task.descriptionPreview }),
        lacks: !!node?.reported?.length && missingCapabilities(node.capabilities, node.reported).length > 0,
      });
      const deps = {
        svc: {
          get: () => { fails("get"); return { comments }; },
          update: (a: any) => { calls.push(["update", a.taskId, a.actor, a.patch]); fails("update"); return { id: a.taskId }; },
          addComment: (a: any) => { calls.push(["addComment", a.taskId, a.content]); fails("addComment"); },
          settleLanded: (a: any) => { calls.push(["settleLanded", a.taskId, a.reason]); fails("settleLanded"); return world.closed ?? null; },
        } as never,
        releaseAndEmit: (a: any) => { calls.push(["release", a.taskId]); fails("release"); return task; },
        emit: (t: unknown) => { calls.push(["emit", t]); },
        log: (m: string) => { calls.push(["log", m]); },
        nameOf: (id: string) => world.names?.[id] ?? id,
        deliveryLanded: world.noProbe ? undefined : async (repo: string, commit: string) => { calls.push(["deliveryLanded", repo, commit]); return thrower(world.landed) ?? null; },
        repoPathOfTask: () => world.repoPath ?? null,
        mainIsRed: async () => thrower(world.mainRed) ?? true,
        node,
      };
      return { deps, calls };
    }

    const capabilities = { os: "linux", tools: [], secrets: [] };
    const nodes = [undefined, { reported: null, capabilities: null }, { reported: [], capabilities }, { reported: ["tool:gh"], capabilities }, { reported: ["os:linux"], capabilities }];

    test("leaveUnfitNode", async () => {
      for (const comments of [[], [say("agent:1", "no browser")]]) {
        for (const node of nodes) {
          for (const throws of [[], ["release"], ["update"], ["addComment"]]) {
            const task = { id: "t", text: "x", requires: ["tool:a"] };
            const world = { comments, throws };
            const { deps, calls } = bunDeps(task, world, node);
            const left = empty.leaveUnfitNode(deps, task as never, "PC", node);
            await same("remote_node_empty.leaveUnfitNode", { task, world, node, nodeName: "PC" }, { left, calls });
          }
        }
      }
    });

    test("returnEmptyNodeRunToTodo", async () => {
      const realNow = Date.now;
      const now = 1_800_000_000_000;
      Date.now = () => now;
      try {
        const tasks = [
          {}, { overflowedAt: "2026-01-01" }, { overflowedAt: "x", machineId: "m1" }, { overflowedAt: "x", machineId: "m1", overflowSkipMachine: "m2" },
          { overflowedAt: "x", overflowSkipMachine: "m9" }, { deliveryCommit: "abcdef0123456789" }, { deliveryCommit: "abcdef0123", reopenedActor: "human" },
          { priorCommit: "1234567890", overflowedAt: "x" }, { deliveryCommit: "", priorCommit: "1234567890" }, { text: "vedi ~/Projects/x.md e /Users/a/b" },
          { descriptionPreview: "apri ~/.claude/notes.md" },
        ];
        const worlds: Array<Record<string, any>> = [
          {}, { repoPath: "/r", landed: true, closed: { id: "t", status: "done" } }, { repoPath: "/r", landed: true, closed: { id: "t", status: "review" } },
          { repoPath: "/r", landed: true }, { repoPath: "/r", landed: false }, { repoPath: "/r", landed: { throw: "git" } }, { repoPath: "/r", landed: true, noProbe: true },
          { repoPath: "/r", landed: true, throws: ["settleLanded"] }, { repoPath: "/r", landed: true, throws: ["update"] }, { repoPath: "/r", landed: true, comments: [say("user", "rifai meglio")] },
          { repoPath: "/r", landed: true, comments: [say("system", "La CI su main è rossa dopo il land")] },
          { repoPath: "/r", landed: true, mainRed: false, closed: { id: "t", status: "done" }, comments: [say("system", "La CI su main è rossa dopo il land")] },
          { comments: [say("agent:1", "uguale a prima")] }, { comments: [say("agent:1", "uguale")], throws: ["addComment"] }, { comments: [say("agent:1", "no browser")] },
          { comments: [say("agent:1", "Scelgo?\n```question\n- a\n- b\n```")] }, { throws: ["release"] }, { names: { m2: "Nodo", m9: "" } },
        ];
        for (const patch of tasks) {
          for (const script of worlds) {
            for (const [runs, noMemory] of [[1, false], [2, false], [2, true]] as const) {
              const task = { id: "t", text: "fai", ...patch };
              const world = { ...script, now };
              const { deps, calls } = bunDeps(task, world, undefined);
              const memory = new Map<string, string>();
              const results: boolean[] = [];
              for (let i = 0; i < runs; i++) {
                results.push(await empty.returnEmptyNodeRunToTodo({ ...deps, lastBlock: noMemory ? undefined : memory }, task as never, "PC"));
              }
              await same("remote_node_empty.returnEmptyNodeRunToTodo", { task, world, nodeName: "PC", runs, noMemory }, { results, calls, block: memory.get("t") ?? null });
            }
          }
        }
      } finally {
        Date.now = realNow;
      }
    });

    test("the block survives a restart, in the same file", async () => {
      const dir = mkdtempSync(join(tmpdir(), "blocks-"));
      const task = { id: "t", text: "fai" };
      const world = { comments: speech([say("agent:1", "Stesso blocco: 42")]), now: 0 };
      try {
        const bunFile = join(dir, "bun.json"), rustFile = join(dir, "rust.json");
        for (const file of [bunFile, rustFile]) writeFileSync(file, "not json");
        const blocks = new empty.EmptyRunBlocks();
        blocks.persistTo(bunFile);
        blocks.set("t", empty.emptyRunBlock(world.comments)!);
        await driver.call("remote_node_empty.returnEmptyNodeRunToTodo", { task, world, nodeName: "PC", file: rustFile });
        expect(readFileSync(rustFile, "utf8")).toBe(readFileSync(bunFile, "utf8"));
        const again = await driver.call("remote_node_empty.returnEmptyNodeRunToTodo", { task, world, nodeName: "PC", file: rustFile }) as { results: boolean[] };
        expect(again.results).toEqual([true]);
        expect(readFileSync(rustFile, "utf8")).toBe("{}");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
