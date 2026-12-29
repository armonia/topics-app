/**
 * `bun test --preload`: the existing Bun tests of the task service run with the
 * records of the Rust crate in place of `tasks/{delivery,land,shared-delivery-claims}.ts`
 * and of the smaller files of the group. A database in memory becomes a file,
 * since the driver is another process.
 */
import { mock } from "bun:test";
import * as sqlite from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "records-db-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
let files = 0;
class Database extends sqlite.Database {
  constructor(file?: string, options?: number | object) {
    const memory = !file || file === ":memory:";
    super(memory ? join(dir, `${++files}.db`) : file, memory ? { create: true, readwrite: true } : options as number);
    if (memory) this.run("PRAGMA synchronous = OFF");
  }
}
mock.module("bun:sqlite", () => ({ ...sqlite, Database, default: Database }));

const at = (file: string) => join(import.meta.dir, "../../..", file);
const { rust, applyWrites, rustDeliveryClaims, rustDeliveryMethods, rustLandMethods } = await import("./records-bridge");

const claims = { ...(await import("../../../server/services/tasks/shared-delivery-claims")) };
mock.module(at("server/services/tasks/shared-delivery-claims.ts"), () => ({
  createSharedDeliveryClaims: (db: sqlite.Database, opts: object, core: never) => rustDeliveryClaims(db, opts, core, claims.createSharedDeliveryClaims(db, opts, core)),
}));
mock.module(at("server/services/tasks/delivery.ts"), () => ({ createDeliveryMethods: rustDeliveryMethods }));
const { listLandingAuditCandidates } = await import("../../../server/services/landing-candidates");
mock.module(at("server/services/tasks/land.ts"), () => ({
  createLandMethods: (db: sqlite.Database, opts: object, shared: { now(): string }) => rustLandMethods(db, opts, shared, () => listLandingAuditCandidates(db, shared.now())),
}));

type Json = any;
const path = { ...(await import("../../../server/services/landing-path")) };
mock.module(at("server/services/landing-path.ts"), () => ({
  ...path,
  recordPathEvent: (db: Json, taskId: string, event: string) => { rust("recordPathEvent", db, { taskId, event }, { write: (w) => applyWrites(db, w, null) }); },
  lastApprovalAt: (db: Json, taskId: string) => rust("lastApprovalAt", db, { taskId }),
  lastForcedApprovalAt: (db: Json, taskId: string) => rust("lastForcedApprovalAt", db, { taskId }),
  rank: (values: number[], q: number) => rust("rank", null, { values, q }),
  landingPathReport: (db: Json, now: number, days?: number, top?: number) => rust("landingPathReport", db, { now, days, top }),
  // As the server does it: the silent cards, GitHub's answers, then the cards read again.
  findStalledCards: async (db: Json, now: number, queued: (p: string, t: string) => boolean, githubQueue: (p: string, t: string) => Promise<string> = async () => "out", limitMinutes?: number) => {
    const said = new Map<string, string>();
    for (const [p, t] of rust("silentCards", db, { now, limitMinutes })) said.set(t, await githubQueue(p, t));
    return rust("findStalledCards", db, { now, limitMinutes }, { queued: ([p, t]) => queued(p, t), githubQueue: ([, t]) => said.get(t) });
  },
}));

const pending = { ...(await import("../../../server/services/pending-delivery-store")) };
mock.module(at("server/services/pending-delivery-store.ts"), () => ({
  ...pending,
  savePendingDelivery: (db: Json, entry: object) => { rust("savePending", db, entry); },
  bumpPendingDeliveryRound: (db: Json, taskId: string) => rust("bumpPending", db, { taskId }),
  forgetPendingDelivery: (db: Json, taskId: string) => { rust("forgetPending", db, { taskId }); },
  loadPendingDeliveries: (db: Json) => rust("loadPending", db, {}),
}));

const feedback = { ...(await import("../../../server/services/delivery-feedback")) };
mock.module(at("server/services/delivery-feedback.ts"), () => ({
  ...feedback,
  pickFeedback: (thread: object[]) => rust("pickFeedback", null, { thread }),
  collectFeedback: (db: Json, taskId: string) => rust("collectFeedback", db, { taskId }),
  unansweredFeedback: (items: object[], summary: string) => rust("unansweredFeedback", null, { items, summary }),
  formatFeedbackList: (items: object[]) => rust("formatFeedbackList", null, { items }),
}));

const sheet = { ...(await import("../../../server/services/delivery-sheet")) };
mock.module(at("server/services/delivery-sheet.ts"), () => ({
  ...sheet,
  wrapText: (text: string, perLine: number, maxLines: number) => rust("wrapText", null, { text, perLine, maxLines }),
  deliverySheetPath: (mediaDir: string, taskId: string) => rust("deliverySheetPath", null, { mediaDir, taskId }),
  renderDeliverySheet: (data: object) => rust("renderDeliverySheet", null, data),
  makeSheetWriter: (dir: string) => (taskId: string, svg: string) => rust("writeSheet", null, { dir, taskId, svg }),
}));

const note = { ...(await import("../../../shared/card-merge-note")) };
mock.module(at("shared/card-merge-note.ts"), () => ({
  ...note,
  mergedIntoNote: (id: string, title: string) => rust("mergedIntoNote", null, { id, title }),
  mergedIntoOf: (comments?: object[]) => rust("mergedIntoOf", null, { comments }),
  archivedSentence: (comments?: object[]) => rust("archivedSentence", null, { comments }),
}));
