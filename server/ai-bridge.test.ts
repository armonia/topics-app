/**
 * @covers BRIDGE-01
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import net from "node:net";
import { mkdtempSync, rmSync, existsSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guiSessionName } from "./pty-bridge-platform.mjs";

// Integration test for server/ai-bridge.mjs — the detached broker daemon.
// Uses `cat` as a clean-pipe child (echoes stdin→stdout, no PTY) so we can
// assert the offset/replay/idempotency contract deterministically.

const SOCK = join(tmpdir(), `ai-bridge-test-${process.pid}.sock`);
let storeDir = "";
let daemon: ReturnType<typeof Bun.spawn> | null = null;

/** One NDJSON socket connection with a frame queue + async waiter. */
function connect(): Promise<{
  send: (m: object) => void;
  next: (pred: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(SOCK);
    const frames: any[] = [];
    const waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void }> = [];
    let buf = "";
    // Arrival order, stamped on every frame: a frame matched late may have
    // arrived early and waited in `frames`, and some assertions are about order.
    let seq = 0;
    sock.on("data", (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let m: any; try { m = JSON.parse(line); } catch { continue; }
        m.__seq = ++seq;
        const wi = waiters.findIndex((w) => w.pred(m));
        if (wi >= 0) { const [w] = waiters.splice(wi, 1); w.resolve(m); }
        else frames.push(m);
      }
    });
    sock.on("error", reject);
    sock.on("connect", () => resolve({
      send: (m) => sock.write(JSON.stringify(m) + "\n"),
      next: (pred, timeoutMs = 3000) => new Promise((res, rej) => {
        const hit = frames.findIndex(pred);
        if (hit >= 0) { const [m] = frames.splice(hit, 1); return res(m); }
        // A timed-out waiter must LEAVE the queue: the data handler matches
        // waiters before frames, so a dead one silently eats the next frame it
        // matches — the assertion after an intentional timeout then fails on a
        // frame that did arrive.
        const w = { pred, resolve: (m: any) => { clearTimeout(t); res(m); } };
        const t = setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          rej(new Error("frame timeout"));
        }, timeoutMs);
        waiters.push(w);
      }),
      close: () => sock.destroy(),
    }));
  });
}

const b64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

beforeAll(async () => {
  storeDir = mkdtempSync(join(tmpdir(), "ai-bridge-store-"));
  daemon = Bun.spawn([process.execPath, join(import.meta.dir, "ai-bridge.mjs"), "--socket", SOCK, "--store-dir", storeDir], {
    stdout: "ignore", stderr: "inherit",
  });
  // Wait for the socket FILE to exist first — net.connect to a not-yet-created
  // unix path can hang rather than error under Bun, so never connect blind.
  for (let i = 0; i < 100 && !existsSync(SOCK); i++) await new Promise((r) => setTimeout(r, 100));
  const c = await connect();
  c.close();
}, 20000);

afterAll(() => {
  try { daemon?.kill(); } catch { /* process may already have exited */ }
  try { rmSync(storeDir, { recursive: true, force: true }); } catch { /* test teardown: temp dir may already be gone */ }
});

describe("ai-bridge daemon", () => {
  test("spawn → write echoes back as offset-addressed data frames; attach replays losslessly", async () => {
    const c = await connect();
    const id = "topic:echo1";
    c.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {} });
    const spawned = await c.next((m) => m.type === "spawned" && m.id === id);
    expect(typeof spawned.pid).toBe("number");

    c.send({ type: "write", id, data: "line1\n" });
    const d1 = await c.next((m) => m.type === "data" && m.id === id);
    expect(d1.offset).toBe(0);
    expect(b64(d1.chunk)).toBe("line1\n");

    c.send({ type: "write", id, data: "line2\n" });
    const d2 = await c.next((m) => m.type === "data" && m.id === id && m.offset === 6);
    expect(b64(d2.chunk)).toBe("line2\n");

    // A SECOND client attaches from 0 → gets the whole buffer replayed, line-aligned.
    const c2 = await connect();
    c2.send({ type: "attach", id, fromOffset: 0 });
    const replay = await c2.next((m) => m.type === "data" && m.id === id);
    expect(b64(replay.chunk)).toBe("line1\nline2\n");
    const ack = await c2.next((m) => m.type === "attached" && m.id === id);
    expect(ack.endOffset).toBe(12);
    expect(ack.alive).toBe(true);

    // Attach from a mid-offset → only the tail.
    const c3 = await connect();
    c3.send({ type: "attach", id, fromOffset: 6 });
    const tail = await c3.next((m) => m.type === "data" && m.id === id);
    expect(b64(tail.chunk)).toBe("line2\n");

    c.close(); c2.close(); c3.close();
  });

  test("a write frame cut inside a UTF-8 character reaches the child intact", async () => {
    const c = await connect();
    const id = "topic:utf8write";
    c.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {} });
    await c.next((m) => m.type === "spawned" && m.id === id);
    const text = "perché è già così".repeat(4) + "\n";
    const frame = Buffer.from(JSON.stringify({ type: "write", id, data: text }) + "\n", "utf8");
    // Cut between the two bytes of the first "é", sent as two socket chunks.
    const cut = frame.indexOf(Buffer.from("é", "utf8")) + 1;
    const raw = net.connect(SOCK);
    await new Promise<void>((r) => raw.on("connect", () => r()));
    await new Promise<void>((r) => raw.write(frame.subarray(0, cut), () => r()));
    await new Promise((r) => setTimeout(r, 50));
    raw.end(frame.subarray(cut));
    let got = "";
    while (Buffer.byteLength(got) < Buffer.byteLength(text)) {
      const d = await c.next((m) => m.type === "data" && m.id === id);
      got += b64(d.chunk);
    }
    expect(got).toBe(text);
    c.send({ type: "kill", id });
    c.close();
  });

  // Protocol 3 (server/providers/claude/row-turn.ts): where a row's message
  // reached the child. Never inside a line: a mark written in the middle of the
  // child's JSON line would break that line for every reader of the store.
  test("a write's mark goes into the store at the next line boundary, before the child's answer", async () => {
    const c = await connect();
    const id = "topic:marks";
    const markLine = (m: string) => JSON.stringify({ type: "topics_delivered", mark: m }) + "\n";
    c.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {} });
    await c.next((m) => m.type === "spawned" && m.id === id);
    c.send({ type: "write", id, data: "abc" });
    await c.next((m) => m.type === "data" && m.id === id && b64(m.chunk) === "abc");
    c.send({ type: "write", id, data: "def\nxyz\n", mark: "R1" });
    await c.next((m) => m.type === "data" && m.id === id && b64(m.chunk) === "xyz\n");
    c.send({ type: "write", id, data: "q\n", mark: "R2" });
    await c.next((m) => m.type === "data" && m.id === id && b64(m.chunk) === "q\n");

    const c2 = await connect();
    c2.send({ type: "attach", id, fromOffset: 0 });
    const replay = await c2.next((m) => m.type === "data" && m.id === id);
    expect(b64(replay.chunk)).toBe(`abcdef\n${markLine("R1")}xyz\n${markLine("R2")}q\n`);
    expect((await c2.next((m) => m.type === "attached" && m.id === id)).protocol).toBe(5);
    c.close(); c2.close();
  });

  test("spawn is idempotent per id (never a second child on the same transcript)", async () => {
    const c = await connect();
    const id = "topic:idem1";
    c.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {} });
    const first = await c.next((m) => m.type === "spawned" && m.id === id);
    c.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {} });
    const second = await c.next((m) => m.type === "spawned" && m.id === id);
    expect(second.resumed).toBe(true);
    expect(second.pid).toBe(first.pid);
    c.close();
  });

  // Regression (2026-07-29): a restarted server re-spawns onto the child the
  // daemon kept alive. The idempotent branch acked the pid but left the new
  // socket OUT of `attached`, so the child's answers went nowhere and the chat
  // hung on "stream lento — il provider è ancora connesso" forever. Whoever allow-italian: quotes the slow-stream notice verbatim
  // spawns must be attached, exactly like the fresh-spawn branch.
  test("re-spawning onto a live session attaches the caller to the live stream", async () => {
    const owner = await connect();
    const id = "topic:idem2";
    owner.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {} });
    await owner.next((m) => m.type === "spawned" && m.id === id);
    owner.send({ type: "write", id, data: "before\n" });
    await owner.next((m) => m.type === "data" && m.id === id);

    // A FRESH client (the restarted server) re-spawns the same id.
    const restarted = await connect();
    restarted.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {} });
    const ack = await restarted.next((m) => m.type === "spawned" && m.id === id);
    expect(ack.resumed).toBe(true);

    // Live-only: the pre-existing output is NOT replayed into the new caller
    // (it would re-fold earlier turns), but everything from now on IS.
    restarted.send({ type: "write", id, data: "after\n" });
    const live = await restarted.next((m) => m.type === "data" && m.id === id);
    expect(b64(live.chunk)).toBe("after\n");
    expect(live.offset).toBe(7); // "before\n" — not replayed, just skipped

    owner.close(); restarted.close();
  });

  /**
   * Regression (23/09, "Process exited with code 143" after approving a plan):
   * approving changes the topic's config, `refreshSessionConfig` kills the
   * idle child and the next turn spawns at once. The kill only SENDS SIGTERM,
   * so the child is still `alive` when the spawn lands, and the idempotent
   * branch handed the caller that DYING child (`resumed: true`). It exited
   * 143 a moment later and the turn died with it; the Retry button worked because by
   * then the old child was gone. A child being killed is not reusable: the
   * spawn must get a fresh one.
   */
  test("a spawn that lands while the child is being killed gets a FRESH child", async () => {
    const c = await connect();
    const id = "topic:killrace";
    // A child that ignores nothing: SIGTERM ends it, but not before the spawn
    // below reaches the daemon (same socket, next frame).
    c.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {} });
    const first = await c.next((m) => m.type === "spawned" && m.id === id);
    c.send({ type: "kill", id });
    c.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {} });
    const second = await c.next((m) => m.type === "spawned" && m.id === id);
    expect(second.resumed, "handed the dying child back").not.toBe(true);
    expect(second.pid).not.toBe(first.pid);
    // And the new child really answers: the turn does not die with the old one.
    c.send({ type: "write", id, data: "hello\n" });
    const live = await c.next((m) => m.type === "data" && m.id === id && b64(m.chunk).includes("hello"));
    expect(b64(live.chunk)).toContain("hello");
    c.send({ type: "list" });
    const list = await c.next((m) => m.type === "list");
    expect(list.sessions.filter((s: any) => s.id === id && s.alive).map((s: any) => s.pid)).toEqual([second.pid]);
    // The old child's exit (143 from SIGTERM) must not be announced under this
    // id once the new child is handed out: the client would route it to the NEW
    // child's handler and end its turn. Before that it is the old child's own
    // exit, and it happens whenever the kill and the spawn reach the daemon in
    // two reads (seen on CI: the child died in between).
    await c.next((m) => m.type === "exit" && m.id === id && m.__seq < second.__seq, 1).catch(() => null);
    await expect(c.next((m) => m.type === "exit" && m.id === id, 1500)).rejects.toThrow("frame timeout");
    // The new child's store survived the old one's teardown: an attach from 0
    // still replays what it said.
    c.send({ type: "attach", id, fromOffset: 0 });
    const attached = await c.next((m) => m.type === "attached" && m.id === id);
    expect(attached.alive).toBe(true);
    expect(attached.endOffset).toBeGreaterThan(0);
    c.close();
  });

  /**
   * The same race, from the output side (found by the verifier on 23/09):
   * frames carry only the id, so whatever the dying child prints during its
   * SIGTERM grace would reach the NEW child's handler as if it had said it.
   */
  test("output of a dying child never reaches the caller as the id's output", async () => {
    const c = await connect();
    const id = "topic:killtalk";
    // Prints on SIGTERM, then exits a beat later.
    const script = "trap 'echo last-words; sleep 0.3; exit 0' TERM; while [ -e \"$PWD\" ] && kill -0 $PPID 2>/dev/null; do sleep 0.05; done";
    c.send({ type: "spawn", id, cliPath: "/bin/sh", args: ["-c", script], cwd: storeDir, env: {} });
    await c.next((m) => m.type === "spawned" && m.id === id);
    await new Promise((r) => setTimeout(r, 150)); // let the trap be installed
    c.send({ type: "kill", id });
    await expect(
      c.next((m) => m.type === "data" && m.id === id && b64(m.chunk).includes("last-words"), 1200),
    ).rejects.toThrow("frame timeout");
    c.close();
  });

  test("list reports the session; kill removes it", async () => {
    const c = await connect();
    const id = "topic:kill1";
    c.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {} });
    await c.next((m) => m.type === "spawned" && m.id === id);

    c.send({ type: "list" });
    const list = await c.next((m) => m.type === "list");
    expect(list.sessions.some((s: any) => s.id === id && s.alive)).toBe(true);

    c.send({ type: "kill", id });
    // `killed` is only the ACK that teardown was INITIATED (SIGTERM sent). The
    // session is removed from the map in onDead, which fires when the child
    // actually exits — so wait for the `exit` frame (broadcast immediately
    // before `sessions.delete`) before listing, or the list races the reap.
    await c.next((m) => m.type === "killed" && m.id === id);
    await c.next((m) => m.type === "exit" && m.id === id);

    c.send({ type: "list" });
    const list2 = await c.next((m) => m.type === "list");
    expect(list2.sessions.some((s: any) => s.id === id)).toBe(false);
    c.close();
  });

  test("protocol 5: every reply echoes its request's rid, broadcasts carry none", async () => {
    // The client pairs an ack with its request by `rid` (ai-bridge-client.ts,
    // handleFrame). A reply without it falls back to "oldest waiter of the same
    // shape", which a late ack or a write's error can mislead.
    const c = await connect();
    const id = "topic:rid1";
    c.send({ type: "spawn", id, cliPath: "cat", args: [], cwd: storeDir, env: {}, rid: 11 });
    const spawned = await c.next((m) => m.type === "spawned" && m.id === id);
    expect(spawned.rid).toBe(11);

    c.send({ type: "attach", id, fromOffset: 0, rid: 12 });
    const attached = await c.next((m) => m.type === "attached" && m.id === id);
    expect(attached).toMatchObject({ rid: 12, alive: true, protocol: 5 });

    c.send({ type: "attach", id: "topic:rid-none", fromOffset: 0, rid: 13 });
    expect(await c.next((m) => m.type === "attached" && m.id === "topic:rid-none")).toMatchObject({ rid: 13, missing: true });

    c.send({ type: "list", rid: 14 });
    expect((await c.next((m) => m.type === "list")).rid).toBe(14);

    c.send({ type: "ping", pid: process.pid, rid: 15 });
    const pong = await c.next((m) => m.type === "pong");
    expect(pong.rid).toBe(15);
    // Session and live children: the client rebuilds the daemon off these two. The daemon is
    // shared by this file's tests, so the live ones are at least the `cat` above.
    expect(pong.session).toBe(guiSessionName());
    expect(pong.live).toBeGreaterThanOrEqual(1);

    // A spawn the daemon cannot start: `spawn()` throws on a non-string file.
    c.send({ type: "spawn", id: "topic:rid-bad", cliPath: 42, args: [], cwd: storeDir, env: {}, rid: 16 });
    const bad = await c.next((m) => m.type === "error" && m.id === "topic:rid-bad");
    expect(bad.error).toContain("spawn failed");
    expect(bad.rid).toBe(16);

    c.send({ type: "write", id: "topic:rid-none", data: "x\n", rid: 17 });
    expect(await c.next((m) => m.type === "error" && m.id === "topic:rid-none")).toMatchObject({ rid: 17, error: "no live session" });

    c.send({ type: "bogus", id, rid: 18 });
    expect((await c.next((m) => m.type === "error" && /unknown type/.test(m.error))).rid).toBe(18);

    // A request without rid (an older client) gets a reply without one.
    c.send({ type: "list" });
    expect("rid" in (await c.next((m) => m.type === "list"))).toBe(false);

    // Output and teardown are broadcasts: no request of this socket to answer.
    c.send({ type: "write", id, data: "hi\n", rid: 19 });
    expect("rid" in (await c.next((m) => m.type === "data" && m.id === id))).toBe(false);
    c.send({ type: "kill", id, rid: 20 });
    expect("rid" in (await c.next((m) => m.type === "killed" && m.id === id))).toBe(false);
    expect("rid" in (await c.next((m) => m.type === "exit" && m.id === id))).toBe(false);
    c.close();
  });

  // The server kills a native turn after reading its `end` line, and the host has
  // usually exited by then: onDead already ran, so nothing else would ever close
  // the fd or unlink the store (one leak per turn, for the daemon's whole life).
  test("killing a session whose child already exited frees its store file and fd at once", async () => {
    const c = await connect();
    const id = "native:topic:leak1";
    c.send({ type: "spawn", id, cliPath: "/bin/sh", args: ["-c", "printf 'end\\n'"], cwd: storeDir, env: {} });
    await c.next((m) => m.type === "spawned" && m.id === id);
    await c.next((m) => m.type === "exit" && m.id === id);
    c.send({ type: "kill", id });
    await c.next((m) => m.type === "killed" && m.id === id);
    // Same socket, next frame: the kill has been handled when `list` answers.
    c.send({ type: "list" });
    const list = await c.next((m) => m.type === "list");
    expect(list.sessions.some((s: any) => s.id === id)).toBe(false);
    const files = readdirSync(storeDir).filter((f) => f.startsWith("native_topic_leak1"));
    expect(files).toEqual([]);
    const lsof = Bun.spawnSync(["lsof", "-p", String(daemon!.pid)]).stdout.toString();
    expect(lsof.includes("native_topic_leak1")).toBe(false);
    c.close();
  });

  test("exit frame fires when the child ends; a late attach still replays the completed output", async () => {
    const c = await connect();
    const id = "topic:done1";
    // `sh -c 'printf ...'` writes then exits → completed-while-down analogue.
    c.send({ type: "spawn", id, cliPath: "/bin/sh", args: ["-c", "printf 'done-line\\n'"], cwd: storeDir, env: {} });
    await c.next((m) => m.type === "spawned" && m.id === id);
    const exit = await c.next((m) => m.type === "exit" && m.id === id);
    expect(exit.exitCode).toBe(0);
    expect(exit.endOffset).toBe(10);

    // Late attach after exit → the buffer is still replayable (Case 1).
    const c2 = await connect();
    c2.send({ type: "attach", id, fromOffset: 0 });
    const replay = await c2.next((m) => m.type === "data" && m.id === id);
    expect(b64(replay.chunk)).toBe("done-line\n");
    const ack = await c2.next((m) => m.type === "attached" && m.id === id);
    expect(ack.alive).toBe(false);
    expect(ack.exitCode).toBe(0);
    c.close(); c2.close();
  });
});

// Il replay non è più UN frame grande quanto lo store.
//
// Prima: `readFileSync` dell'intero file, `subarray`, base64 di tutto, una riga
// JSON sola. Su uno store di produzione da 7 MB sono ~9,8 MB su una riga, ~25 MB
// di stringhe temporanee per attach, e dall'altra parte un `JSON.parse` di quella
// taglia prima che UN byte diventi utile. Misurato col banco
// (`scripts/ai-bridge-replay-bench.ts`): sei attach così mettono in coda 44 MB su
// un socket solo e le risposte escono a scaletta fino a 5s — mentre il daemon,
// interrogato da un altro processo, risponde a un ping in 4 ms.
//
// Il contratto che questi test difendono è che tagliare non cambia NIENTE di
// osservabile a parte la taglia dei frame: stessi byte, stesso ordine, offset
// contigui, e zero byte quando non c'è niente da rimandare.
describe("ai-bridge replay a fette", () => {
  const SLICE = 1024 * 1024; // deve restare allineato a REPLAY_SLICE_BYTES

  test("uno store da 3 MB arriva in più frame, contigui e byte-identici", async () => {
    const id = "topic:slice1";
    const riga = JSON.stringify({ type: "stream_event", text: "à".repeat(200) }) + "\n";
    const contenuto = riga.repeat(Math.ceil((3 * 1024 * 1024) / Buffer.byteLength(riga)));
    const big = join(storeDir, "big.ndjson");
    writeFileSync(big, contenuto, "utf8");
    const totale = Buffer.byteLength(contenuto);

    const c = await connect();
    c.send({ type: "spawn", id, cliPath: "/bin/sh", args: ["-c", `cat ${big}`], cwd: storeDir, env: {} });
    await c.next((m) => m.type === "spawned" && m.id === id);
    const exit = await c.next((m) => m.type === "exit" && m.id === id, 15_000);
    expect(exit.endOffset).toBe(totale);

    // Un client FRESCO riattacca da 0: è la fase 1 di `reattach`.
    const c2 = await connect();
    c2.send({ type: "attach", id, fromOffset: 0 });
    const ack = await c2.next((m) => m.type === "attached" && m.id === id, 15_000);
    expect(ack.endOffset).toBe(totale);

    // I `data` precedono l'ack sullo stesso socket: a questo punto sono tutti
    // già in coda, e si drenano finché non ne resta nessuno.
    const frames: Array<{ offset: number; chunk: string }> = [];
    for (;;) {
      try { frames.push(await c2.next((m) => m.type === "data" && m.id === id, 500)); }
      catch { break; }
    }

    expect(frames.length).toBeGreaterThanOrEqual(3);
    let atteso = 0;
    const pezzi: Buffer[] = [];
    for (const f of frames) {
      expect(f.offset).toBe(atteso);          // contigui: nessun buco, nessuna sovrapposizione
      const buf = Buffer.from(f.chunk, "base64");
      expect(buf.byteLength).toBeLessThanOrEqual(SLICE);
      pezzi.push(buf);
      atteso += buf.byteLength;
    }
    expect(atteso).toBe(totale);
    expect(Buffer.concat(pezzi).equals(Buffer.from(contenuto, "utf8"))).toBe(true);

    c.close(); c2.close();
  }, 40_000);

  test("attach dalla coda esatta non consegna nemmeno un byte", async () => {
    const id = "topic:slice2";
    const c = await connect();
    c.send({ type: "spawn", id, cliPath: "/bin/sh", args: ["-c", "printf 'x\\ny\\n'"], cwd: storeDir, env: {} });
    await c.next((m) => m.type === "spawned" && m.id === id);
    const exit = await c.next((m) => m.type === "exit" && m.id === id);

    const c2 = await connect();
    c2.send({ type: "attach", id, fromOffset: exit.endOffset });
    const ack = await c2.next((m) => m.type === "attached" && m.id === id);
    expect(ack.endOffset).toBe(exit.endOffset);
    await expect(c2.next((m) => m.type === "data" && m.id === id, 400)).rejects.toThrow("frame timeout");
    c.close(); c2.close();
  }, 20_000);
});

// The daemon is spawned detached and unref'd, so nothing in the OS will ever
// clean it up: retiring itself is its ONLY exit path. This used to be broken
// silently — the monitor tested `process.ppid === 1`, which Bun never updates
// after reparenting — and abandoned daemons piled up for days.
describe.concurrent("ai-bridge orphan monitor", () => {
  // The six tests share no state (separate sock, store and daemon each), so
  // they run concurrently: wall time is the longest one, not the sum.
  // Shrink the monitor tick so tests don't sit through the real 5s production
  // interval. Production never sets TOPICS_AI_BRIDGE_MONITOR_TICK_MS.
  const MONITOR_TICK_MS = 500;
  const FAST_ENV = { TOPICS_AI_BRIDGE_MONITOR_TICK_MS: String(MONITOR_TICK_MS) };

  /** Poll until `pred` holds or the deadline passes. */
  async function until(pred: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return pred();
  }

  test("a daemon whose --parent-pid is dead shuts down once no client is connected", async () => {
    const sock = join(tmpdir(), `ai-bridge-orphan-${process.pid}.sock`);
    const store = mkdtempSync(join(tmpdir(), "ai-bridge-orphan-store-"));
    // A PID that is certainly dead: spawn something trivial and reap it.
    const corpse = Bun.spawn(["/usr/bin/true"], { stdout: "ignore", stderr: "ignore" });
    await corpse.exited;
    const deadPid = corpse.pid;

    const orphan = Bun.spawn(
      [process.execPath, join(import.meta.dir, "ai-bridge.mjs"),
        "--socket", sock, "--store-dir", store, "--parent-pid", String(deadPid)],
      { stdout: "ignore", stderr: "ignore", env: { ...process.env, ...FAST_ENV, TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS: "1000" } },
    );
    try {
      expect(await until(() => existsSync(sock), 10_000)).toBe(true);
      // Monitor ticks at MONITOR_TICK_MS, then a 1s grace: 8s is ample headroom.
      let exited = false;
      void orphan.exited.then(() => { exited = true; });
      expect(await until(() => exited, 8_000)).toBe(true);
      // A clean shutdown() unlinks its socket; a stale one would strand it.
      expect(existsSync(sock)).toBe(false);
    } finally {
      try { orphan.kill(); } catch { /* already gone — that's the pass case */ }
      try { rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }, 20_000);

  test("a probe that connects and closes does NOT renew the orphan's lease", async () => {
    // How the immortal daemons survived. Every bridge that tries to be born runs
    // checkExistingBridge(), which connects here and closes within milliseconds.
    // The monitor counted any connection as "the server reattached" and cleared
    // the deadline, so ai-bridge/daemon.log on 2026-08-14 alternated "Parent died
    // … exit in 90s" and "Server reconnected" forever, with pid 41214 still alive
    // 12 minutes in — dead parent, zero peers on its socket.
    const sock = join(tmpdir(), `ai-bridge-probe-${process.pid}.sock`);
    const store = mkdtempSync(join(tmpdir(), "ai-bridge-probe-store-"));
    const corpse = Bun.spawn(["/usr/bin/true"], { stdout: "ignore", stderr: "ignore" });
    await corpse.exited;

    const orphan = Bun.spawn(
      [process.execPath, join(import.meta.dir, "ai-bridge.mjs"),
        "--socket", sock, "--store-dir", store, "--parent-pid", String(corpse.pid)],
      { stdout: "ignore", stderr: "ignore", env: {
        ...process.env,
        ...FAST_ENV,
        TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS: "1000",
        // A real probe lasts ~0.5s (connect → ping → pong → close); the
        // threshold sits above it, so the probes below never count as a
        // server. Every assertion is unchanged, only the windows shrink.
        TOPICS_AI_BRIDGE_REAL_CLIENT_MS: "1500",
      } },
    );
    let probing: ReturnType<typeof setInterval> | null = null;
    const open = new Set<ReturnType<typeof net.connect>>();
    try {
      expect(await until(() => existsSync(sock), 10_000)).toBe(true);
      let exited = false;
      void orphan.exited.then(() => { exited = true; });
      // OVERLAPPING probes: each holds for half a second, a new one every
      // 400ms. The socket is never free — the buggy version never even armed
      // its deadline — yet no single connection reaches 1.5s, so none of them
      // is a server.
      probing = setInterval(() => {
        const probe = net.connect(sock);
        open.add(probe);
        probe.on("error", () => { /* il ponte se n'è andato: è il caso di successo */ });
        setTimeout(() => { open.delete(probe); probe.destroy(); }, 500).unref();
      }, 400);
      // With MONITOR_TICK_MS=500ms, ORPHAN_GRACE_MS=1s, and one REAL_CLIENT_MS*2
      // extension: at most ~5s total.
      expect(await until(() => exited, 15_000)).toBe(true);
    } finally {
      if (probing) clearInterval(probing);
      for (const p of open) { try { p.destroy(); } catch { /* già chiuso */ } }
      try { orphan.kill(); } catch { /* already gone — that's the pass case */ }
      try { rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }, 25_000);

  test("a client that hangs up while the daemon still has bytes for it does not keep the orphan alive", async () => {
    // How nine test daemons were still alive twelve hours on (25/09). A client
    // went away with frames still queued for it: Bun emitted 'end' on the
    // daemon's side and then neither 'finish' nor 'close', so the socket stayed
    // in `clients` for good and the monitor took it for a server that had come
    // back. The real claude-code provider test hit it 4 runs out of 5; a client
    // that stops reading and hangs up under a flood hits it every time.
    const sock = join(tmpdir(), `ai-bridge-hangup-${process.pid}.sock`);
    const store = mkdtempSync(join(tmpdir(), "ai-bridge-hangup-store-"));
    const corpse = Bun.spawn(["/usr/bin/true"], { stdout: "ignore", stderr: "ignore" });
    await corpse.exited;

    const orphan = Bun.spawn(
      [process.execPath, join(import.meta.dir, "ai-bridge.mjs"),
        "--socket", sock, "--store-dir", store, "--parent-pid", String(corpse.pid)],
      // REAL_CLIENT_MS at 1s: the client counts as a server that came back
      // before it hangs up, which is the state the stale entry froze.
      { stdout: "ignore", stderr: "ignore", env: { ...process.env, ...FAST_ENV,
        TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS: "1000", TOPICS_AI_BRIDGE_REAL_CLIENT_MS: "1000" } },
    );
    let client: net.Socket | null = null;
    try {
      expect(await until(() => existsSync(sock), 10_000)).toBe(true);
      let exited = false;
      void orphan.exited.then(() => { exited = true; });
      client = net.connect({ path: sock, allowHalfOpen: true });
      await new Promise<void>((r) => client!.once("connect", () => r()));
      client.pause();
      // Four megabytes the client never reads, then a child that stays alive.
      client.write(JSON.stringify({ type: "spawn", id: "hangup", cliPath: "/bin/sh",
        args: ["-c", "head -c 4000000 /dev/zero; exec sleep 600"], cwd: store, env: {} }) + "\n");
      await new Promise((r) => setTimeout(r, 1_500));
      client.end();
      await new Promise((r) => setTimeout(r, 300));
      client.destroy();
      // Monitor tick 500ms and a 1s grace from the hang-up: about 2s.
      expect(await until(() => exited, 8_000)).toBe(true);
    } finally {
      client?.destroy();
      try { orphan.kill(); } catch { /* already gone — that's the pass case */ }
      try { rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }, 25_000);

  test("a server that recycles its socket under a flood and comes back after the grace keeps its sessions", async () => {
    // Production's pose after any restart: the spawner long dead (53082's parent
    // is), a live server attached. Under a flood the server's loop stalls, its
    // watchdog recycles the socket, and the reconnect waits behind the next
    // stall. Hanging up is leaving (the test above), so the daemon outlives the
    // gap only because it adopted the server that pinged it with its pid. On
    // the hang-up fix alone it shut down and took the session with it.
    const sock = join(tmpdir(), `ai-bridge-recycle-${process.pid}.sock`);
    const store = mkdtempSync(join(tmpdir(), "ai-bridge-recycle-store-"));
    const corpse = Bun.spawn(["/usr/bin/true"], { stdout: "ignore", stderr: "ignore" });
    await corpse.exited;
    const orphan = Bun.spawn(
      [process.execPath, join(import.meta.dir, "ai-bridge.mjs"),
        "--socket", sock, "--store-dir", store, "--parent-pid", String(corpse.pid)],
      { stdout: "ignore", stderr: "ignore", env: { ...process.env, ...FAST_ENV,
        TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS: "1000", TOPICS_AI_BRIDGE_REAL_CLIENT_MS: "1000" } },
    );
    let first: net.Socket | null = null;
    let again: net.Socket | null = null;
    const opened = (): Promise<net.Socket> => new Promise((ok, fail) => {
      const c = net.connect(sock, () => ok(c));
      c.once("error", fail);
    });
    try {
      expect(await until(() => existsSync(sock), 10_000)).toBe(true);
      let exited = false;
      void orphan.exited.then(() => { exited = true; });
      first = await opened();
      first.write(JSON.stringify({ type: "ping", pid: process.pid }) + "\n");
      first.write(JSON.stringify({ type: "spawn", id: "recycle", cliPath: "/bin/sh",
        args: ["-c", "head -c 4000000 /dev/zero; exec sleep 600"], cwd: store, env: {} }) + "\n");
      await new Promise((r) => setTimeout(r, 1_700)); // attached long enough to count as the server (REAL_CLIENT_MS 1 s + tick)
      first.pause(); // the loop stands still: nothing read, frames queue in the daemon
      await new Promise((r) => setTimeout(r, 700));
      first.destroy(); // the watchdog recycles
      await new Promise((r) => setTimeout(r, 2_500)); // the next stall, well past the 1 s grace
      expect(exited, "the daemon left while its server was alive the whole time").toBe(false);
      again = await opened();
      let pending = "";
      const list = new Promise<{ sessions?: Array<{ id: string; alive: boolean }> }>((ok) => {
        again!.on("data", (d) => {
          pending += d.toString();
          for (const line of pending.split("\n")) {
            try { const m = JSON.parse(line); if (m.type === "list") ok(m); } catch { /* partial or other frame */ }
          }
        });
      });
      again.write(JSON.stringify({ type: "list" }) + "\n");
      expect((await list).sessions?.map((x) => ({ id: x.id, alive: x.alive }))).toEqual([{ id: "recycle", alive: true }]);
    } finally {
      first?.destroy();
      again?.destroy();
      try { orphan.kill(); } catch { /* already gone */ }
      try { rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }, 30_000);

  test("a daemon with a LIVE parent stays up", async () => {
    const sock = join(tmpdir(), `ai-bridge-live-${process.pid}.sock`);
    const store = mkdtempSync(join(tmpdir(), "ai-bridge-live-store-"));
    // Our own PID is alive by definition.
    const daemon2 = Bun.spawn(
      [process.execPath, join(import.meta.dir, "ai-bridge.mjs"),
        "--socket", sock, "--store-dir", store, "--parent-pid", String(process.pid)],
      { stdout: "ignore", stderr: "ignore", env: { ...process.env, ...FAST_ENV, TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS: "1000" } },
    );
    try {
      expect(await until(() => existsSync(sock), 10_000)).toBe(true);
      let exited = false;
      void daemon2.exited.then(() => { exited = true; });
      // With MONITOR_TICK_MS=500ms: well past several ticks + grace — still there.
      await new Promise((r) => setTimeout(r, 2_000));
      expect(exited).toBe(false);
    } finally {
      try { daemon2.kill(); } catch { /* ignore */ }
      try { rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }, 15_000);

  test("an orphan adopts the server that came back: that server's disconnect no longer runs out its grace", async () => {
    // The production daemon on 25/09: its spawner dead, the server that
    // reconnected alive but gone quiet (a stalled loop, a recycled socket).
    const sock = join(tmpdir(), `ai-bridge-adopt-${process.pid}.sock`);
    const store = mkdtempSync(join(tmpdir(), "ai-bridge-adopt-store-"));
    const corpse = Bun.spawn(["/usr/bin/true"], { stdout: "ignore", stderr: "ignore" });
    await corpse.exited;
    const orphan = Bun.spawn(
      [process.execPath, join(import.meta.dir, "ai-bridge.mjs"),
        "--socket", sock, "--store-dir", store, "--parent-pid", String(corpse.pid)],
      { stdout: "ignore", stderr: "ignore", env: { ...process.env, ...FAST_ENV, TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS: "1000", TOPICS_AI_BRIDGE_REAL_CLIENT_MS: "500" } },
    );
    let exited = false;
    void orphan.exited.then(() => { exited = true; });
    try {
      expect(await until(() => existsSync(sock), 10_000)).toBe(true);
      const server = net.connect(sock);
      await new Promise((r) => server.once("connect", r));
      server.write(JSON.stringify({ type: "ping", pid: process.pid }) + "\n");
      // Attached long enough to be a server, and at least one monitor tick.
      await new Promise((r) => setTimeout(r, 1_100));
      server.destroy();
      // Past the 1 s grace and several ticks: this process is alive, so is the daemon.
      await new Promise((r) => setTimeout(r, 2_200));
      expect(exited).toBe(false);
    } finally {
      try { orphan.kill(); } catch { /* ignore */ }
      try { rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }, 20_000);
});
