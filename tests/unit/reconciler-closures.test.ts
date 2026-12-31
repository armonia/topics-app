/**
 * What the reconciler closes with no commit, how it reruns a red of the machine,
 * and the ready pull requests no card carries.
 * @covers KANBAN-RECON-01, KANBAN-RECON-02, KANBAN-RECON-07, KANBAN-RECON-08, KANBAN-RECON-10
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runMigrations } from "../../scripts/lib/db/db";
import type { GithubJob, GithubRun } from "../../server/services/ci-evidence";
import { MAX_CI_ATTEMPTS, CI_RETRY_MS } from "../../server/services/reconciler/decide";
import { createReconcilerPass, EFFECT_GRACE_MS } from "../../server/services/reconciler/pass";
import { createLedger } from "../../server/services/reconciler/ledger";
import { readMachineRed, rerunMachineRed, type CiPort } from "../../server/services/reconciler-topics-ci";
import { createTopicsEffects, STANDING_NOTE_PREFIX } from "../../server/services/reconciler-topics-effects";
import { createTopicsFacts } from "../../server/services/reconciler-topics-facts";
import { readNoCode } from "../../server/services/reconciler-topics-nocode";
import { createTaskService } from "../../server/services/tasks";

const COMMIT = "c".repeat(40);
const HEAD = "e".repeat(40);
const PROOF = "`bun test x` exit 0";

const job = (step: string, conclusion = "failure"): GithubJob => ({
  id: 1, name: "unit-1", status: "completed", conclusion,
  steps: [{ name: step, status: "completed", conclusion }],
});

function rig() {
  const db = new Database(":memory:");
  runMigrations(db, join(import.meta.dir, "../.."));
  const svc = createTaskService(db);
  const ledger = createLedger(db);
  const clock = { now: Date.now() };
  const world = {
    outside: null as string | null | undefined,
    lands: 0,
    onMain: false,
    attempt: 1,
    conclusion: "failure",
    step: "Set up job",
    fellAt: 0,
    reruns: [] as string[][],
    pulls: [] as object[],
  };
  const port: CiPort = {
    repo: async () => ({ ok: true, value: "o/r" }),
    runs: async () => ({ ok: true, value: [{ id: 7, head_sha: HEAD, event: "pull_request", path: ".github/workflows/ci.yml", status: "completed", conclusion: world.conclusion, html_url: "", run_attempt: world.attempt, updated_at: new Date(world.fellAt).toISOString() } as GithubRun] }),
    jobs: async () => ({ ok: true, value: [job(world.step)] }),
  };
  const repoOf = async () => "/repo";
  const onMain = async () => world.onMain;
  const outsideMain = async () => world.outside;
  const run = async (argv: string[]) => {
    if (argv[0] !== "gh") return { code: 0, out: "git@github.com:o/r.git\n", err: "" };
    if (argv[1] === "run") { world.reruns.push(argv); world.attempt += 1; world.fellAt = clock.now; return { code: 0, out: "", err: "" }; }
    if (argv.includes("--head")) return { code: 0, out: JSON.stringify([{ state: "OPEN", mergeable: "MERGEABLE", headRefOid: HEAD }]), err: "" };
    return { code: 0, out: JSON.stringify(world.pulls), err: "" };
  };
  const facts = createTopicsFacts({
    svc, repoOf, onMain, outsideMain, run,
    reviewRequired: () => false,
    turnAlive: () => false,
    machineBlock: () => null,
    quotaSpentUntil: () => null,
    landPending: () => false,
    branchExists: async () => true,
    machineRed: (repo, head) => readMachineRed(repo, head, port),
    boardRepo: () => "/repo",
  });
  const effects = createTopicsEffects({
    svc,
    recover: async () => {},
    relaunchLand: async () => { world.lands += 1; },
    outsideMain,
    noCode: (id) => readNoCode(id, { svc, repoOf, onMain, outsideMain }),
    rerunCi: (_id, head) => rerunMachineRed("/repo", head, run, port),
    changed: () => {},
    now: () => clock.now,
  });
  // A new pass each time is a restart: nothing but the database survives.
  const boot = () => createReconcilerPass({ ledger: createLedger(db), facts, effects, isActive: () => true, now: () => clock.now });
  ledger.setMode("p", "on", clock.now);
  const card = (set: string, ...args: Array<string | number>) => {
    const t = svc.create({ projectId: "p", text: "a card" });
    db.run(`UPDATE tasks SET ${set} WHERE id = ?`, [...args, t.id]);
    return t.id;
  };
  const codeless = (said: string, extra = "") => {
    const id = card(`status = 'review', delivery_branch = 'topics/x'${extra}`);
    svc.addComment({ taskId: id, author: `agent:${id}`, content: said });
    return id;
  };
  const status = (id: string) => svc.get(id)!.task.status;
  const thread = (id: string) => svc.get(id)!.comments.map((c) => c.content).join("\n");
  const reason = (id: string) => { const d = ledger.card(id)!.decision; return "reason" in d ? d.reason : ""; };
  return { db, svc, ledger, clock, world, boot, card, codeless, status, thread, reason };
}

describe("a delivery without code", () => {
  it("closes on the proof the agent wrote, with the proof on the thread", async () => {
    const r = rig();
    const id = r.codeless(`Checked: ${PROOF}`);
    await r.boot()();
    expect(r.status(id)).toBe("done");
    expect(r.thread(id)).toContain("chiusa con la prova");
  });

  it("stays open without proof, and says who it waits for", async () => {
    const r = rig();
    const id = r.codeless("I think it is fine");
    await r.boot()();
    expect(r.status(id)).toBe("review");
    expect(r.reason(id)).toContain("without proof");
  });

  it("stays open while a commit of its branch is outside main, proof or not", async () => {
    const r = rig();
    r.world.outside = "d".repeat(40);
    const id = r.codeless(`Checked: ${PROOF}`);
    await r.boot()();
    expect(r.status(id)).toBe("review");
    expect(r.reason(id)).toContain("not on main");
  });

  it("stays open when the branch cannot be read, or files were left uncommitted", async () => {
    const r = rig();
    r.world.outside = undefined;
    const unread = r.codeless(`Checked: ${PROOF}`);
    const dirty = r.codeless(`Checked: ${PROOF}`, ", delivery_uncommitted_files = 2");
    await r.boot()();
    expect([r.status(unread), r.status(dirty)]).toEqual(["review", "review"]);
  });

  it("stays open, proof or not, where somebody chose a person or a person took the card", async () => {
    const r = rig();
    const said = `Checked: ${PROOF}`;
    const asks = r.codeless(said, ", auto_merge_intent = 'ai_ask'");
    const reviewed = r.codeless(said);
    r.db.run("INSERT INTO card_step_owners (card_id, step, owner) VALUES (?, 'review', 'person')", [reviewed]);
    const taken = r.codeless(said);
    r.db.run("INSERT INTO card_holds (card_id, held_by, held_at) VALUES (?, 'user', '2026-12-24')", [taken]);
    await r.boot()();
    expect([asks, reviewed, taken].map(r.status)).toEqual(["review", "review", "review"]);
    expect(r.reason(asks)).toContain("a person's approval");
  });

  it("closes a duplicate of a done card, and waits while the other one is open", async () => {
    const r = rig();
    const done = r.card("status = 'done', delivery_commit = ?", COMMIT);
    r.world.onMain = true;
    const open = r.card("status = 'backlog'");
    const ofDone = r.codeless(`Doppione di ${done.slice(0, 8)}: niente da fare.`);
    const outright = [`È un doppione della card ${done.slice(0, 8)}.`, `Verificato.\n**Card doppione di \`${done}\`**`].map((said) => r.codeless(said));
    const ofOpen = r.codeless(`This is a duplicate of card ${open.slice(0, 8)}.`);
    const ofNothing = r.codeless("duplicate of deadbeef");
    await r.boot()();
    expect([ofDone, ...outright].map(r.status)).toEqual(["done", "done", "done"]);
    expect(r.status(ofOpen)).toBe("review");
    expect(r.reason(ofOpen)).toContain("not done on main yet");
    expect(r.status(ofNothing)).toBe("review");
    expect(r.reason(ofNothing)).toContain("not on this board");
  });

  it("takes a done card with no commit as proof of nothing, unless the delivery carries its own", async () => {
    const r = rig();
    const empty = r.card("status = 'done'");
    const bare = r.codeless(`Doppione di ${empty.slice(0, 8)}: niente da fare.`);
    const proven = r.codeless(`Doppione di ${empty.slice(0, 8)}.\n${PROOF}`);
    await r.boot()();
    expect([r.status(bare), r.status(proven)]).toEqual(["review", "done"]);
    expect(r.reason(bare)).toContain("done with no commit");
  });

  it("reads a denial as no duplicate at all, the earlier claim included", async () => {
    const r = rig();
    const done = r.card("status = 'done', delivery_commit = ?", COMMIT);
    r.world.onMain = true;
    const short = done.slice(0, 8);
    const denied = [
      `Sembrava un doppione della card ${short}, ma mancava il caso vuoto.`, `È un doppione della card ${short}? No, tocca un'altra pagina.`,
      `Escludo che sia un doppione della card ${short}.`, `È un doppione della card ${short}?`, `Ho cercato un doppione della card ${short}.`,
      `Doppione della card ${short}. Anzi, lo escludo.`, `This is a duplicate of ${short}, but it covers one case more.`,
      `Non è un doppione della card ${short}.`, `This isn't a duplicate of ${short}.`, `No, not a duplicate of card ${short}`]
      .map((said) => r.codeless(said));
    const withdrawn = r.codeless(`Doppione di ${short}.`);
    r.svc.addComment({ taskId: withdrawn, author: `agent:${withdrawn}`, content: `Ho riletto: non è un doppione di ${short}.` });
    await r.boot()();
    expect([...denied, withdrawn].map(r.status)).toEqual([...denied, withdrawn].map(() => "review"));
  });
});

describe("a CI red of the machine", () => {
  const delivered = (r: ReturnType<typeof rig>) =>
    r.card("status = 'review', delivery_commit = ?, delivery_branch = 'topics/x'", COMMIT);

  it("is rerun once per attempt, survives restarts, stops at the cap and says who", async () => {
    const r = rig();
    const id = delivered(r);
    await r.boot()();
    await r.boot()();
    expect(r.world.reruns).toHaveLength(1);
    expect(r.world.reruns[0]).toContain("--failed");
    for (let i = 0; i < 12; i++) { r.clock.now += EFFECT_GRACE_MS; await r.boot()(); }
    expect(r.world.reruns).toHaveLength(MAX_CI_ATTEMPTS);
    expect(r.status(id)).toBe("review");
    r.clock.now += 10 * 60_000;
    await r.boot()();
    const note = r.svc.get(id)!.comments.filter((c) => c.content.startsWith(STANDING_NOTE_PREFIX)).at(-1)!.content;
    expect(note).toContain("anche dopo 6 rilanci");
    expect(note).toContain("Tocca a: una persona");
  });

  it("is not asked again within ten minutes of a run that fell at once", async () => {
    const r = rig();
    delivered(r);
    await r.boot()();
    r.clock.now += CI_RETRY_MS / 2;
    await r.boot()();
    expect(r.world.reruns).toHaveLength(1);
  });

  it("leaves a red the code wrote alone", async () => {
    const r = rig();
    r.world.step = "Unit tests";
    delivered(r);
    await r.boot()();
    expect(r.world.reruns).toHaveLength(0);
  });
});

describe("ready pull requests no card carries", () => {
  const pull = (number: number, over: object = {}) => ({
    number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, headRefName: `b${number}`,
    isDraft: false, mergeable: "MERGEABLE", reviewDecision: "", author: { login: "someone" },
    statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], ...over,
  });

  it("lists them with who looks and the next step, keeps the time, and leaves out the rest", async () => {
    const r = rig();
    r.card("status = 'backlog', delivery_branch = 'b2'");
    r.world.pulls = [
      pull(1), pull(2), pull(3, { isDraft: true }), pull(4, { mergeable: "CONFLICTING" }),
      pull(5, { statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }] }),
      pull(6, { reviewDecision: "APPROVED" }),
    ];
    const first = r.clock.now;
    await r.boot()();
    r.clock.now += 45 * 60_000;
    await r.boot()();
    expect(r.ledger.pulls("p").map((p) => [p.number, p.owner, p.next, p.since])).toEqual([
      [1, "someone", "review", first], [6, "someone", "merge", first],
    ]);
    r.ledger.setMode("p", "off", r.clock.now);
    expect(r.ledger.pulls()).toEqual([]);
  });
});
