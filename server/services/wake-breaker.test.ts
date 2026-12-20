/**
 * A node whose wakes keep failing is not picked as a sleeping target.
 * 2026-11-10: the PC stuck at the login screen got 17 cards in half an hour.
 *
 * And an open window survives a restart of the server: production restarts at
 * every land that touches `server/`, and each restart used to hand the broken
 * node a fresh try (21/11: 27 cards moved onto one broken PC in a day). A
 * restart is simulated here by creating the breaker again on the same file.
 *
 * @covers KANBAN-76
 */
import { afterEach, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pickOverflowMachine, type OverflowMachine } from "./dispatch-overflow";
import { createWakeBreaker, nodeOwnBeat, NODE_BREAKERS_FILE, WAKE_BEAT_FRESH_MS, WAKE_OPEN_BASE_MS } from "./wake-breaker";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const pc: OverflowMachine = { id: "pc", name: "PC", kind: "node", online: true, wakeable: true };
const opts = { cloudCredit: false, githubOrigin: false, model: null, load: () => 0 };

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
/** A breaker file in a fresh temp dir, never the server's real one. */
function breakerFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "wake-breaker-"));
  dirs.push(dir);
  return join(dir, "state", "node-breakers.json");
}
/** The server starting again: a new breaker on the same file. */
function restart(name: string, file: string, clock: { t: number }) {
  const b = createWakeBreaker(name, () => clock.t);
  b.persistTo(file);
  return b;
}

test("two failed wakes in a row: the sleeping PC is no longer a target, until the window ends", () => {
  const clock = { t: 0 };
  const b = createWakeBreaker("wake", () => clock.t);
  const pick = () => pickOverflowMachine([pc], { ...opts, wakeBlocked: (id) => b.isOpen(id) });
  expect(pick()?.id).toBe("pc");
  b.failure("pc");
  expect(pick()?.id).toBe("pc");
  b.failure("pc");
  expect(pick()).toBeNull();
  clock.t += WAKE_OPEN_BASE_MS + 1;
  expect(pick()?.id).toBe("pc");
  b.failure("pc"); // third failure: the window doubles
  clock.t += WAKE_OPEN_BASE_MS + 1;
  expect(pick()).toBeNull();
  b.success("pc");
  expect(pick()?.id).toBe("pc");
});

test("riavvio a finestra aperta: il freno ricreato dallo stesso file resta aperto fino alla scadenza, e il conto continua", () => {
  const clock = { t: 1_000_000 };
  const file = breakerFile();
  const before = restart("wake", file, clock);
  before.failure("pc");
  before.failure("pc");
  const until = before.openUntil("pc");

  clock.t += 60_000;
  const after = restart("wake", file, clock);
  expect(after.isOpen("pc")).toBe(true);
  expect(after.openUntil("pc")).toBe(until);

  clock.t = until! + 1;
  expect(after.isOpen("pc")).toBe(false);
  // The failure count came through the restart: the next failure doubles the window.
  after.failure("pc");
  expect(after.openUntil("pc")).toBe(clock.t + 2 * WAKE_OPEN_BASE_MS);
  // A run that starts closes it, and the restart after that sees it closed.
  after.success("pc");
  expect(restart("wake", file, clock).isOpen("pc")).toBe(false);
});

test("una finestra già scaduta al riavvio si scarta: il fallimento resta, la finestra no", () => {
  const clock = { t: 1_000_000 };
  const file = breakerFile();
  const before = restart("wake", file, clock);
  before.failure("pc");
  before.failure("pc");

  clock.t = before.openUntil("pc")! + 1;
  const after = restart("wake", file, clock);
  expect(after.isOpen("pc")).toBe(false);
  // The window is gone, the failure is not: the node still counts as a failed wake and the next one doubles.
  expect(after.hasFailed("pc")).toBe(true);
  after.failure("pc");
  expect(after.isOpen("pc")).toBe(true);
});

test("file assente o corrotto: stato vuoto, mai un'eccezione, e la prossima scrittura lo rifà valido", () => {
  const clock = { t: 1_000_000 };
  for (const content of [null, "{ non è json"]) {
    const file = breakerFile();
    if (content !== null) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); }
    const b = restart("wake", file, clock);
    expect(b.isOpen("pc")).toBe(false);
    b.failure("pc");
    b.failure("pc");
    expect(restart("wake", file, clock).isOpen("pc")).toBe(true);
  }
});

test("i due freni condividono il file senza cancellarsi a vicenda", () => {
  const clock = { t: 1_000_000 };
  const file = breakerFile();
  const wake = restart("wake", file, clock);
  const hang = restart("hang", file, clock);
  wake.failure("pc");
  wake.failure("pc");
  hang.failure("node-2");
  hang.failure("node-2");

  expect(restart("wake", file, clock).isOpen("pc")).toBe(true);
  expect(restart("hang", file, clock).isOpen("node-2")).toBe(true);
  // Each breaker reads its own section: the PC is not hung, node-2 does wake.
  expect(restart("hang", file, clock).isOpen("pc")).toBe(false);
  expect(restart("wake", file, clock).isOpen("node-2")).toBe(false);
});

test("il file dei freni sta nella cartella .state del checkout in produzione: git la ignora", () => {
  // An untracked file in the production checkout root holds every land shut (17/09, mem-samples.json).
  const r = Bun.spawnSync(["git", "check-ignore", "-q", join(".state", NODE_BREAKERS_FILE)], { cwd: join(import.meta.dir, "..", ".."), env: gitEnv() });
  expect(r.exitCode).toBe(0);
});

/**
 * THE BREAKER YIELDS TO A PROOF OF LIFE (LOSSLESS-04, card 6fe6b6a6). 28/11: the
 * node-prep veto (winwake failed while the tunnel was alive) opened the breaker
 * on a PC that was awake and beating every 30 s; only the timer could close it,
 * so 4 seats stood idle until 22:03. The count of failures stays, so a new
 * failure still doubles the window.
 *
 * @covers LOSSLESS-04
 */
function withBeat(file: string | null, clock: { t: number }, beats: Map<string, number>) {
  const b = createWakeBreaker("wake", () => clock.t, (id) => beats.get(id) ?? null);
  if (file) b.persistTo(file);
  return b;
}

test("due fallimenti poi un battito fresco: il freno cede e la card va al PC", () => {
  const clock = { t: 10_000_000 };
  const beats = new Map<string, number>();
  const b = withBeat(null, clock, beats);
  const pick = () => pickOverflowMachine([pc], { ...opts, wakeBlocked: (id) => b.isOpen(id) });
  b.failure("pc");
  b.failure("pc");
  expect(pick()).toBeNull();
  clock.t += 5_000;
  beats.set("pc", clock.t);
  expect(b.isOpen("pc")).toBe(false);
  expect(b.openUntil("pc")).toBeNull();
  expect(pick()?.id).toBe("pc");
});

test("battito più vecchio del fallimento, o più vecchio di 90 s: il freno resta aperto fino alla scadenza", () => {
  const clock = { t: 10_000_000 };
  const beats = new Map<string, number>([["pc", clock.t - 1_000]]);
  const b = withBeat(null, clock, beats);
  b.failure("pc");
  b.failure("pc");
  // The beat came BEFORE the last failure: it proves nothing about the wake that just failed.
  expect(b.isOpen("pc")).toBe(true);
  // A beat after the failure, but older than the freshness window: the PC went quiet again.
  beats.set("pc", clock.t + 1_000);
  clock.t += 1_000 + WAKE_BEAT_FRESH_MS + 1;
  expect(b.isOpen("pc")).toBe(true);
  expect(b.openUntil("pc")).not.toBeNull();
  clock.t = b.openUntil("pc")! + 1;
  expect(b.isOpen("pc")).toBe(false);
});

test("dopo la cessione un fallimento nuovo raddoppia la finestra e il battito precedente non la cede", () => {
  const clock = { t: 10_000_000 };
  const beats = new Map<string, number>();
  const b = withBeat(null, clock, beats);
  b.failure("pc");
  b.failure("pc");
  clock.t += 1_000;
  beats.set("pc", clock.t);
  expect(b.isOpen("pc")).toBe(false);
  clock.t += 10_000;
  b.failure("pc");
  expect(b.openUntil("pc")).toBe(clock.t + 2 * WAKE_OPEN_BASE_MS);
  // The beat is older than this new failure: still shut, until the next beat arrives.
  expect(b.isOpen("pc")).toBe(true);
  clock.t += 30_000;
  beats.set("pc", clock.t);
  expect(b.isOpen("pc")).toBe(false);
});

test("riga cloud: il battito non fa cedere il freno (14/11), perché la prova di vita non esiste per lei", () => {
  const fresh = new Date(1_000_000).toISOString();
  const row = { baseUrl: "https://cloud.example", lastHeartbeatAt: fresh };
  const isCloud = (u: string) => u.includes("cloud");
  expect(nodeOwnBeat(row, isCloud)).toBeNull();
  expect(nodeOwnBeat({ baseUrl: "https://pc.example", lastHeartbeatAt: fresh }, isCloud)).toBe(1_000_000);
  expect(nodeOwnBeat({ baseUrl: null, lastHeartbeatAt: fresh }, isCloud)).toBeNull();
  expect(nodeOwnBeat({ baseUrl: "https://pc.example", lastHeartbeatAt: "not a date" }, isCloud)).toBeNull();
  // Wired as the server does: the cloud row stays on the timer.
  const clock = { t: 1_000_000 };
  const rows = new Map([["cloud", row]]);
  const b = createWakeBreaker("wake", () => clock.t, (id) => { const r = rows.get(id); return r ? nodeOwnBeat(r, isCloud) : null; });
  b.failure("cloud");
  b.failure("cloud");
  clock.t += 1_000;
  expect(b.isOpen("cloud")).toBe(true);
});

test("la finestra adottata dal file al boot cede subito se il battito è fresco, e lastFailureAt passa dal file", () => {
  const clock = { t: 10_000_000 };
  const file = breakerFile();
  const first = withBeat(file, clock, new Map());
  first.failure("pc");
  first.failure("pc");
  clock.t += 5_000;
  const beats = new Map([["pc", clock.t]]);
  const after = withBeat(file, clock, beats);
  expect(after.isOpen("pc")).toBe(false);
  // A beat older than the persisted failure does not count: the file carried the instant.
  const stale = withBeat(file, clock, new Map([["pc", clock.t - 5_000]]));
  expect(stale.isOpen("pc")).toBe(true);
});

test("alive: un battito fresco si legge anche a freno chiuso, senza toccare il conto", () => {
  const clock = { t: 10_000_000 };
  const beats = new Map<string, number>();
  const b = withBeat(null, clock, beats);
  expect(b.alive("pc")).toBe(false);
  beats.set("pc", clock.t - 10_000);
  expect(b.alive("pc")).toBe(true);
  clock.t += WAKE_BEAT_FRESH_MS;
  expect(b.alive("pc")).toBe(false);
});
