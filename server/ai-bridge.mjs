// AI Bridge Daemon — hosts Claude Code `--output-format stream-json` sessions in
// a DETACHED process so chat/dispatch AI turns survive a server restart AND a
// crash (the server reconnects and re-attaches to the still-running turn).
//
// Sibling of pty-bridge.mjs (same singleton / orphan-grace / Unix-socket NDJSON
// scaffolding) but deliberately NOT a PTY: a pseudo-terminal's cooked mode
// corrupts clean NDJSON (stdin echo bleeds into stdout, \n→\r\n, canonical mode
// truncates >1KB stdin lines). We use PLAIN PIPES via child_process.spawn, and a
// per-session APPEND-ONLY, OFFSET-ADDRESSABLE, LINE-ALIGNED store file so a
// reattaching server can replay exactly the bytes it missed, starting on a JSON
// line boundary. Runs under the same Bun as the server (no node-pty → no Rust
// port needed; the Tauri desktop shell talks to the launchd Bun server).
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
// runtime-dep-ok: import ESM fratello, non uno spawn (come in pty-bridge.mjs).
import { guiSessionName } from './pty-bridge-platform.mjs';

// The user's REAL home (getpwuid, not $HOME): the daemon can be respawned by a
// server whose $HOME was clobbered by a sandbox ancestor. An explicit per-spawn
// env.HOME still wins (test sandboxes rely on that). Mirrors pty-bridge.mjs.
let _realHome;
function realHome() {
  if (_realHome !== undefined) return _realHome;
  let h = '';
  try { h = userInfo().homedir || ''; } catch { /* getpwuid failed */ }
  _realHome = h || process.env.HOME || '';
  return _realHome;
}

// What this daemon's frames carry. A live daemon outlives server deploys (it
// holds the CLIs), so a server may talk to an older one and must know it.
// 2: `attached` carries `lastDataAt`, the child's last write. Absent means 1.
// 3: a `write` with a `mark` (the row it answers) leaves `{"type":"topics_delivered",
//    "mark":…}` in the store, at a line boundary, before the data reaches stdin
//    (server/providers/claude/row-turn.ts). An older daemon ignores the field.
// 4: every reply to a request echoes the request's `rid`, so the client pairs an
//    ack with the request it answers instead of with the oldest one of its shape
//    (server/lib/ai-bridge-client.ts, handleFrame). Broadcasts carry none.
// 5: `spawn` takes `pool: { key, max, lifetime }`: the session is one of several
//    sharing a host process, the daemon multiplexing that process's pipes (see
//    "Pooled hosts" below). Everything else about it (store, attach, replay,
//    list, kill, exit) is a session's own. An older daemon ignores the field and
//    starts a process per session, which is why a pooled program must also run
//    alone.
const PROTOCOL = 5;

// --- Configuration ---
function argOf(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const socketPath = argOf('--socket') || getDefaultSocketPath();
const pidPath = socketPath.replace(/\.sock$/, '.pid');
const storeDir = argOf('--store-dir') || path.join('/tmp', `topics-ai-bridge-store-${hashCwd()}`);
// PID of the server that spawned us, for the orphan monitor. NOT derivable from
// process.ppid here — Bun never refreshes it after reparenting to init (see the
// monitor in start()). Absent when the daemon is started by hand.
const parentPid = Number(argOf('--parent-pid')) || null;
// A single turn's NDJSON is normally well under this; a run that blows past it is
// pathological → we emit `error` and the server falls back to a fresh turn.
const MAX_STORE_BYTES = 64 * 1024 * 1024;
const KILL_GRACE_MS = 3_000;
const RETENTION_MS = 6 * 60 * 60_000; // sweep dead session files older than 6h
const SWEEP_EVERY_MS = 10 * 60_000;
// Retire a daemon nobody is using. Generous: it applies even with a LIVE parent,
// and a server sitting between turns holds no client connection.
const IDLE_EXIT_MS = 30 * 60_000;

function hashCwd() {
  return createHash('md5').update(process.cwd()).digest('hex').slice(0, 8);
}
function getDefaultSocketPath() {
  return `/tmp/topics-ai-bridge-${hashCwd()}.sock`;
}

try { fs.mkdirSync(storeDir, { recursive: true }); } catch { /* best effort */ }

// --- State ---
/**
 * Session = {
 *   child, pid, alive, exitCode, createdAt,
 *   storePath, storeFd, endOffset,      // append-only NDJSON store
 *   attached: Map<socket, deliveredOffset>,  // clients wanting live `data` frames
 *   meta: { cwd, argv },
 * }
 */
const sessions = new Map();  // id -> Session
/** Sessions killed but not yet exited: out of `sessions` (see `kill`), still
 *  owed a SIGKILL on shutdown and an fd close when they finally go. */
const dying = new Set();
const clients = new Set();   // connected server sockets
const connectedAt = new Map(); // socket -> Date.now(), per distinguere un server da una sonda
const serverPids = new Map();  // socket -> the pid its pings carry: who the orphan monitor may adopt

function broadcast(msg) {
  const line = JSON.stringify(msg) + '\n';
  for (const client of clients) { try { client.write(line); } catch { /* dead socket */ } }
}
function sendTo(client, msg) {
  try { client.write(JSON.stringify(msg) + '\n'); } catch { /* dead socket */ }
}
/** A reply to `req` (protocol 4): echoes its `rid`, when it has one. */
function replyTo(client, req, msg) {
  sendTo(client, req?.rid != null ? { ...msg, rid: req.rid } : msg);
}

function storePathFor(id) {
  // id is the topics sessionKey (e.g. "topic:ab12cd34"); sanitize for a filename.
  const safe = String(id).replace(/[^A-Za-z0-9_.-]/g, '_');
  return path.join(storeDir, `${safe}.ndjson`);
}

// Build the child env: mirror pty-bridge's HOME anchoring + UTF-8 locale + PATH
// hardening so a `claude` spawned under launchd behaves identically to the PTY
// path it replaces.
function buildEnv(env) {
  const merged = { ...process.env, HOME: realHome(), ...env };
  for (const k of Object.keys(merged)) { if (merged[k] == null) delete merged[k]; }
  const hasUtf8 = [merged.LC_ALL, merged.LC_CTYPE, merged.LANG].some((v) => typeof v === 'string' && /utf-?8/i.test(v));
  if (!hasUtf8) { merged.LANG = 'en_US.UTF-8'; merged.LC_CTYPE = 'en_US.UTF-8'; }
  const home = merged.HOME || realHome();
  const extra = [`${home}/.local/bin`, `${home}/.bun/bin`, '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  merged.PATH = [...extra, merged.PATH || ''].filter(Boolean).join(':');
  return merged;
}

function appendToStore(session, buf) {
  if (session.storeClosed) return null; // fd closed (session killed) — drop silently, no EBADF
  const startOffset = session.endOffset;
  try {
    fs.writeSync(session.storeFd, buf);
    session.endOffset += buf.byteLength;
    // When the child last printed anything. The store has no time per line, so
    // this is the only clock a reattach scan can date its replay by.
    session.lastDataAt = Date.now();
    session.midLine = buf[buf.byteLength - 1] !== 10;
  } catch (e) {
    console.error(`[AI Bridge] store write failed for ${session.id}: ${e.message}`);
    return null;
  }
  return startOffset;
}

// Into the store and out to every socket attached at its end: the child's output and the delivery marks alike.
function emit(session, buf) {
  const startOffset = appendToStore(session, buf);
  if (startOffset === null) return;
  if (session.endOffset > MAX_STORE_BYTES) {
    broadcast({ type: 'error', id: session.id, error: 'store size cap exceeded' });
  }
  const frame = { type: 'data', id: session.id, offset: startOffset, chunk: buf.toString('base64') };
  for (const [sock, delivered] of session.attached) {
    if (delivered <= startOffset) {
      sendTo(sock, frame);
      session.attached.set(sock, session.endOffset);
    }
  }
}

// The child's output, with the marks that waited for the end of the line it was
// printing: a mark written in the middle of a JSON line would break that line
// for every reader of the store, live or replayed.
function emitOutput(session, buf) {
  const nl = session.pendingMarks?.length ? buf.indexOf(10) : -1;
  if (nl < 0) { emit(session, buf); return; }
  emit(session, buf.subarray(0, nl + 1));
  for (const mark of session.pendingMarks.splice(0)) emit(session, mark);
  if (nl + 1 < buf.byteLength) emit(session, buf.subarray(nl + 1));
}

// Stream the store bytes [fromOffset, endOffset) to a freshly-attaching socket.
// SYNCHRONOUS read + attach registration in one tick so a concurrent stdout
// 'data' event (which would append + broadcast live) can never interleave and
// create an overlap/gap — node is single-threaded, the child 'data' callback
// cannot run in the middle of this function. Slicing does NOT weaken that: the
// loop below is synchronous from the first byte to the `attached.set`, so no
// other callback can run in the middle of it either.
//
// POSIZIONALE, non `readFileSync` dell'intero file. Il vecchio codice leggeva
// TUTTO lo store a ogni attach e poi ne buttava via il prefisso — anche per
// `resyncStream`, che riattacca dall'ULTIMO byte consumato e nel caso normale
// vuole ZERO byte. Con 27 store fino a 6,9 MB e una raffica di riattacchi dopo
// ogni riconnessione del socket, quella era decine di MB letti e scartati per
// non consegnare niente.
//
// A FETTE, non un frame solo. Un attach da offset 0 su uno store da 7 MB
// produceva UNA riga JSON da ~9,8 MB: base64 dell'intero file più la stringa
// JSON che lo avvolge, cioè ~25 MB di stringhe temporanee per attach, e dal
// lato server un `JSON.parse` altrettanto grande prima che UN solo byte
// diventasse utile. A fette il picco di memoria è costante, il server piega
// mentre il resto arriva, e — cosa che conta per il timeout — chi aspetta
// l'ack vede il replay PROGREDIRE invece di un silenzio lungo secondi.
// Taglia della fetta. Misurata, non scelta a occhio: fette troppo piccole
// pagano il costo per-frame (una riga JSON, un base64, una write, un parse
// dall'altra parte) su un replay che di byte ne ha comunque milioni; fette
// troppo grosse riportano il picco di memoria e la lunga muta che il taglio
// serviva a togliere. L'env esiste per il banco (`ai-bridge-replay-bench.ts`)
// e per i test, non per la produzione.
const REPLAY_SLICE_BYTES = Number(process.env.TOPICS_AI_BRIDGE_REPLAY_SLICE) || 1024 * 1024;

function replayTo(session, socket, fromOffset) {
  const end = session.endOffset;
  const from = Math.max(0, Math.min(fromOffset | 0, end));
  if (end > from) {
    let fd = null;
    try {
      fd = fs.openSync(session.storePath, 'r');
      const buf = Buffer.allocUnsafe(Math.min(REPLAY_SLICE_BYTES, end - from));
      let pos = from;
      while (pos < end) {
        const want = Math.min(buf.byteLength, end - pos);
        const got = fs.readSync(fd, buf, 0, want, pos);
        if (got <= 0) break; // file troncato sotto i piedi: meglio corto che in loop
        sendTo(socket, { type: 'data', id: session.id, offset: pos, chunk: buf.subarray(0, got).toString('base64') });
        pos += got;
      }
    } catch (e) {
      console.error(`[AI Bridge] replay read failed for ${session.id}: ${e.message}`);
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* già chiuso */ } }
    }
  }
  session.attached.set(socket, end);
}


// --- Pooled hosts ---
//
// A turn host costs ~33 MB of resident memory whatever it does, and a machine
// with twenty agents alive paid it twenty times. A POOLED session is a session
// like any other to its clients (own store, own offsets, own exit), but its
// bytes travel through a process shared with up to `max` others.
//
// THE PIPES ARE MULTIPLEXED HERE, NOT IN THE CLIENTS. Each line on the host's
// stdin and stdout is `<tag>\t<payload>`: the tag names the session within that
// host (a counter, never the id, so a killed session's late output can never
// land in the one that replaced it). The store of each session stays what it
// was: its payload lines, whole, append-only. A restarted server replays it
// exactly as it replays a process of its own.
//
// A payload starting with \x01 is a frame of the pipe itself: `\x01kill` to the
// host, `\x01exit <code>` from it (that session is over; the host goes on).
const POOL_IDLE_MS = Number(process.env.TOPICS_AI_BRIDGE_POOL_IDLE_MS) || 60_000;
const poolHosts = new Set();
let poolTagSeq = 0;
const NO_BYTES = Buffer.alloc(0);

function poolKeyOf(pool, cliPath, args) {
  return `${String(pool.key)}|${cliPath}|${(args || []).join(' ')}`;
}

function liveOnHost(host) { return host.tags.size; }

function endHost(host) {
  if (host.ending) return;
  host.ending = true;
  clearTimeout(host.idleTimer);
  try { host.child.stdin.end(); } catch { /* already closed */ }
  const t = setTimeout(() => { try { if (host.alive) host.child.kill('SIGKILL'); } catch { /* process may already have exited */ } }, KILL_GRACE_MS + 3_000);
  t.unref?.();
}

// A host that serves no one is kept briefly for the next turn, then ended. One
// that served its lifetime is ended as soon as it is empty: a leak in a
// long-lived process is bounded by the number of turns it ever ran.
function settleHost(host) {
  if (!host.alive || host.ending || liveOnHost(host) > 0) return;
  clearTimeout(host.idleTimer);
  if (host.served >= host.lifetime) { endHost(host); return; }
  host.idleTimer = setTimeout(() => { if (liveOnHost(host) === 0) endHost(host); }, POOL_IDLE_MS);
  host.idleTimer.unref?.();
}

function pickHost(key, max, lifetime) {
  let best = null;
  for (const h of poolHosts) {
    if (h.key !== key || !h.alive || h.ending || h.served >= h.lifetime || liveOnHost(h) >= h.max) continue;
    if (!best || liveOnHost(h) > liveOnHost(best)) best = h; // fill the fullest: fewest processes
  }
  return best;
}

function finishPooled(session, code) {
  if (!session.alive) return;
  session.alive = false;
  session.exitCode = typeof code === 'number' ? code : null;
  const host = session.host;
  host.tags.delete(session.tag);
  broadcast({ type: 'exit', id: session.id, exitCode: session.exitCode, endOffset: session.endOffset });
  settleHost(host);
}

function routePoolLine(host, line) {
  const tab = line.indexOf(9);
  if (tab <= 0) { console.error(`[AI Bridge] untagged line from a pooled host ${host.pid}`); return; }
  const session = host.tags.get(line.toString('latin1', 0, tab));
  if (!session) return; // killed, or already finished: its late output has no reader
  const payload = line.subarray(tab + 1);
  if (payload[0] === 1) {
    const frame = payload.toString('utf8').trim();
    if (frame.startsWith('\x01exit')) finishPooled(session, Number(frame.slice(5).trim()) || 0);
    return;
  }
  emit(session, payload);
}

function routePoolStderr(host, text) {
  host.err += text;
  let nl;
  while ((nl = host.err.indexOf('\n')) !== -1) {
    const line = host.err.slice(0, nl + 1);
    host.err = host.err.slice(nl + 1);
    const tab = line.indexOf('\t');
    const owner = tab > 0 ? host.tags.get(line.slice(0, tab)) : undefined;
    const targets = owner ? [owner] : [...host.tags.values()];
    const chunk = Buffer.from(owner ? line.slice(tab + 1) : line).toString('base64');
    for (const t of targets) for (const sock of t.attached.keys()) sendTo(sock, { type: 'stderr', id: t.id, chunk });
  }
}

function startHost(msg, key, pool) {
  const { cliPath, args, cwd, env } = msg;
  const child = spawn(cliPath, [...(args || []), '--pool'], { cwd: cwd || realHome(), stdio: ['pipe', 'pipe', 'pipe'], env: buildEnv(env) });
  const host = {
    key, child, pid: child.pid, alive: true, ending: false, served: 0,
    max: Math.max(1, Number(pool.max) || 5), lifetime: Math.max(1, Number(pool.lifetime) || 40),
    tags: new Map(), out: NO_BYTES, err: '', idleTimer: null,
  };
  poolHosts.add(host);
  child.stdout.on('data', (buf) => {
    host.out = host.out.length ? Buffer.concat([host.out, buf]) : buf;
    let from = 0;
    let nl;
    while ((nl = host.out.indexOf(10, from)) !== -1) {
      routePoolLine(host, host.out.subarray(from, nl + 1));
      from = nl + 1;
    }
    host.out = from < host.out.length ? Buffer.from(host.out.subarray(from)) : NO_BYTES;
  });
  child.stderr.on('data', (buf) => routePoolStderr(host, buf.toString('utf8')));
  child.stdin.on('error', () => { /* a dead host: its close handler ends its sessions */ });
  const onDead = (code) => {
    if (!host.alive) return;
    host.alive = false;
    clearTimeout(host.idleTimer);
    poolHosts.delete(host);
    for (const s of [...host.tags.values()]) finishPooled(s, code);
  };
  child.on('close', (code) => onDead(code));
  child.on('error', (e) => { console.error(`[AI Bridge] pooled host error ${host.pid}: ${e.message}`); onDead(null); });
  return host;
}

// A pooled session: a slot on a host, a store of its own.
function spawnPooled(msg, client, storePath, storeFd) {
  const { id, cliPath, args, cwd } = msg;
  const key = poolKeyOf(msg.pool, cliPath, args);
  let host = pickHost(key);
  if (!host) {
    try { host = startHost(msg, key, msg.pool); }
    catch (e) {
      try { fs.closeSync(storeFd); } catch { /* fd may already be closed */ }
      replyTo(client, msg, { type: 'error', id, error: `spawn failed: ${e.message}` });
      return;
    }
  }
  clearTimeout(host.idleTimer);
  const tag = `t${++poolTagSeq}`;
  const session = {
    id, child: null, host, tag, pid: host.pid, alive: true, exitCode: null, createdAt: Date.now(),
    storePath, storeFd, endOffset: 0, attached: new Map(), meta: { cwd, argv: [cliPath, ...(args || []), '--pool'], pooled: true },
  };
  host.served++;
  host.tags.set(tag, session);
  sessions.set(id, session);
  replayTo(session, client, 0);
  replyTo(client, msg, { type: 'spawned', id, pid: host.pid });
}

function writePooled(session, data) {
  for (const line of String(data).split('\n')) {
    if (!line.trim()) continue;
    session.host.child.stdin.write(`${session.tag}\t${line}\n`);
  }
}

// A pooled session killed while its turn runs: the host is told to stop that turn only.
function killPooled(session) {
  const host = session.host;
  if (session.alive) {
    session.alive = false;
    host.tags.delete(session.tag);
    try { host.child.stdin.write(`${session.tag}\t\x01kill\n`); } catch { /* host gone */ }
  }
  session.storeClosed = true;
  try { fs.closeSync(session.storeFd); } catch { /* already closed */ }
  try { fs.unlinkSync(session.storePath); } catch { /* already gone */ }
  session.attached.clear();
  settleHost(host);
}

function handleMessage(msg, client) {
  switch (msg.type) {
    case 'spawn': {
      const { id, cliPath, args, cwd, env } = msg;
      const existing = sessions.get(id);
      // IDEMPOTENT: a live session for this id already exists (e.g. a
      // double-fire, or a server restart re-spawning onto the child the daemon
      // kept alive) → ack the existing pid, never spawn a second `claude` on
      // the same on-disk transcript.
      //
      // The caller is ATTACHED here for the same reason the fresh branch below
      // attaches at offset 0: whoever spawns wants this child's live stream.
      // Skipping it acked a pid and then delivered nothing — `write` still
      // reached the child's stdin, the child answered, and the answer went to
      // the sockets in `attached` (all of them stale). The turn hung on
      // "stream lento — il provider è ancora connesso" until something else
      // attached, i.e. forever.
      //
      // From `endOffset`, not 0: this is a NEW turn on an existing child, so
      // the caller wants what the child emits from now on. Replaying the store
      // would re-fold every earlier turn of that child's lifetime through the
      // caller's fresh handler. A caller that does want the history asks for it
      // explicitly with `attach` (that is what reattach's SCAN pass does).
      if (existing && existing.alive) {
        replayTo(existing, client, existing.endOffset);
        replyTo(client, msg, { type: 'spawned', id, pid: existing.pid, resumed: true });
        break;
      }
      // A dead session lingering for late-attach → replace it (fresh child = fresh store).
      if (existing) { try { fs.closeSync(existing.storeFd); } catch { /* fd may already be closed */ } sessions.delete(id); }

      const storePath = storePathFor(id);
      let storeFd;
      try { storeFd = fs.openSync(storePath, 'w'); } // truncate: a new child = a fresh output stream
      catch (e) { replyTo(client, msg, { type: 'error', id, error: `store open failed: ${e.message}` }); break; }

      if (msg.pool && typeof msg.pool === 'object') { spawnPooled(msg, client, storePath, storeFd); break; }

      let child;
      try {
        child = spawn(cliPath, args || [], { cwd: cwd || realHome(), stdio: ['pipe', 'pipe', 'pipe'], env: buildEnv(env) });
      } catch (e) {
        try { fs.closeSync(storeFd); } catch { /* fd may already be closed */ }
        replyTo(client, msg, { type: 'error', id, error: `spawn failed: ${e.message}` });
        break;
      }

      const session = {
        id, child, pid: child.pid, alive: true, exitCode: null, createdAt: Date.now(),
        storePath, storeFd, endOffset: 0, attached: new Map(), meta: { cwd, argv: [cliPath, ...(args || [])] },
      };
      sessions.set(id, session);

      child.stdout.on('data', (buf) => emitOutput(session, buf));
      child.stderr.on('data', (buf) => {
        const frame = { type: 'stderr', id, chunk: buf.toString('base64') };
        for (const sock of session.attached.keys()) sendTo(sock, frame);
      });
      const onDead = (code) => {
        if (!session.alive) return;
        session.alive = false;
        session.exitCode = typeof code === 'number' ? code : null;
        // A KILLED incarnation that has already been replaced must not announce
        // its exit: the frame carries only the id, and the client would hand it
        // to the NEW child's handler, ending a live turn with this old 143.
        // Nobody is attached to it any more except to hear this very exit.
        const successor = sessions.get(id);
        const replaced = session.killing && successor !== undefined && successor !== session;
        if (!replaced) broadcast({ type: 'exit', id, exitCode: session.exitCode, endOffset: session.endOffset });
        if (session.killing) {
          // Explicit teardown: the child is truly gone now → close fd + remove.
          // (Closing in `kill` while the child still emitted during the
          // SIGTERM→SIGKILL grace caused EBADF writes that DROPPED the tail of
          // the turn's output — the "no output" dispatch failures.)
          session.storeClosed = true;
          try { fs.closeSync(session.storeFd); } catch { /* already closed */ }
          try { fs.unlinkSync(session.storePath); } catch { /* already gone */ }
          dying.delete(session);
          if (sessions.get(id) === session) sessions.delete(id);
        }
        // else keep the session + store for a late attach (Case 1); the sweep reaps it.
      };
      child.on('close', (code) => onDead(code));
      child.on('error', (e) => { console.error(`[AI Bridge] child error ${id}: ${e.message}`); onDead(null); });

      // The spawning client is implicitly attached from offset 0 (it wants the
      // live stream of the turn it just started).
      replayTo(session, client, 0);
      replyTo(client, msg, { type: 'spawned', id, pid: child.pid });
      break;
    }
    case 'write': {
      const s = sessions.get(msg.id);
      if (!s || !s.alive) { replyTo(client, msg, { type: 'error', id: msg.id, error: 'no live session' }); break; }
      // Protocol 3: where this message reached the child, for the row it answers.
      if (typeof msg.mark === 'string') {
        const mark = Buffer.from(JSON.stringify({ type: 'topics_delivered', mark: msg.mark }) + '\n');
        if (s.midLine) (s.pendingMarks ??= []).push(mark); else emit(s, mark);
      }
      try { if (s.host) writePooled(s, msg.data); else s.child.stdin.write(msg.data); } catch (e) { replyTo(client, msg, { type: 'error', id: msg.id, error: e.message }); }
      break;
    }
    case 'attach': {
      const s = sessions.get(msg.id);
      if (!s) { replyTo(client, msg, { type: 'attached', id: msg.id, endOffset: 0, alive: false, exitCode: null, missing: true, protocol: PROTOCOL }); break; }
      replayTo(s, client, msg.fromOffset || 0);
      replyTo(client, msg, { type: 'attached', id: msg.id, endOffset: s.endOffset, alive: s.alive, exitCode: s.exitCode, lastDataAt: s.lastDataAt ?? null, protocol: PROTOCOL });
      break;
    }
    case 'detach': {
      const s = sessions.get(msg.id);
      if (s) s.attached.delete(client);
      break;
    }
    case 'signal': {
      const s = sessions.get(msg.id);
      if (s && s.alive && !s.host) { try { s.child.kill(msg.signal || 'SIGINT'); } catch { /* process may already have exited */ } }
      break;
    }
    case 'kill': {
      const s = sessions.get(msg.id);
      if (s && s.host) {
        sessions.delete(msg.id);
        killPooled(s);
      } else if (s && !s.alive) {
        // Already exited (the usual case for a native turn killed after its
        // `end`): onDead has run and will not run again, so the teardown it
        // would do on exit happens here, or the fd and the file leak forever.
        s.storeClosed = true;
        try { fs.closeSync(s.storeFd); } catch { /* already closed */ }
        try { fs.unlinkSync(s.storePath); } catch { /* already gone */ }
        sessions.delete(msg.id);
      } else if (s) {
        s.killing = true; // onDead does fd close + unlink + delete once the child truly exits
        // A child being killed is no longer THE session for this id. It stays
        // alive for up to KILL_GRACE_MS, and while it was still in the map a
        // spawn landing in that window (refreshSessionConfig kills the idle
        // child and the next turn spawns at once, 23/09) got it back as
        // `resumed: true`: the turn was written to a dying child and ended on
        // "Process exited with code 143". Out of the map now, so the next
        // spawn makes a fresh child; the dying one is finished by its own
        // closure (onDead), and its exit is announced as the old incarnation.
        sessions.delete(msg.id);
        dying.add(s);
        // Nobody listens to it any more: frames carry only the id, so output it
        // prints during the SIGTERM grace would land on the NEW child's handler.
        s.attached.clear();
        // Its store moves aside too: the next spawn opens `storePathFor(id)`
        // with truncation, and onDead would later unlink that path, i.e. the
        // NEW child's store. The open fd follows the rename.
        try {
          const aside = `${s.storePath}.dying-${s.pid}`;
          fs.renameSync(s.storePath, aside);
          s.storePath = aside;
        } catch { /* gone already: onDead's unlink is then a no-op */ }
        try { s.child.kill('SIGTERM'); } catch { /* process may already have exited */ }
        setTimeout(() => { try { if (s.alive) s.child.kill('SIGKILL'); } catch { /* process may already have exited */ } }, KILL_GRACE_MS);
      }
      broadcast({ type: 'killed', id: msg.id });
      break;
    }
    case 'list': {
      const list = [];
      for (const [id, s] of sessions) list.push({ id, pid: s.pid, alive: s.alive, exitCode: s.exitCode, endOffset: s.endOffset, createdAt: s.createdAt });
      replyTo(client, msg, { type: 'list', sessions: list, protocol: PROTOCOL });
      break;
    }
    case 'ping': {
      if (Number.isInteger(msg.pid) && msg.pid > 0) serverPids.set(client, msg.pid);
      // Our pid: a client tells a new daemon from this one by it. Sessione e figli
      // vivi: il client rifà il demone quando la sessione grafica è morta e non c'è
      // un turno da tagliare (vedi guiSessionName).
      let live = 0;
      for (const s of sessions.values()) if (s.alive) live++;
      replyTo(client, msg, { type: 'pong', pid: process.pid, session: guiSessionName(), live });
      break;
    }
    default:
      replyTo(client, msg, { type: 'error', id: msg.id, error: `unknown type: ${msg.type}` });
  }
}

// --- Singleton startup (mirror pty-bridge; probe via ping/pong — no node-pty
//     degradation to detect here) ---
function pidAlive(pid) {
  if (!pid || isNaN(pid)) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function probeBridge(timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!fs.existsSync(socketPath)) { resolve({ ok: false, reason: 'no-socket' }); return; }
    const conn = net.connect(socketPath);
    let buffer = '';
    let done = false;
    const finish = (r) => { if (done) return; done = true; try { conn.destroy(); } catch { /* connection may already be destroyed */ } resolve(r); };
    conn.on('connect', () => {
      conn.write(JSON.stringify({ type: 'ping' }) + '\n');
      conn.on('data', (chunk) => {
        buffer += chunk.toString();
        let nl;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
          try { if (JSON.parse(line).type === 'pong') { finish({ ok: true }); return; } } catch { /* non-JSON line: skip it and keep reading */ }
        }
      });
    });
    conn.on('error', () => finish({ ok: false, reason: 'connect-error' }));
    setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);
  });
}

const lockPath = `${socketPath}.lock`;

/**
 * Exclusive lock on TAKING OVER the socket.
 *
 * Needed because `listen()` on a path that was just unlinked does NOT fail with
 * EADDRINUSE: it creates a brand new file. So N daemons started in the same
 * second can each find the socket free, each unlink it, and each start
 * listening on a file the next one unlinks right after. The result is not a
 * noisy conflict — it is N LIVE processes and none of them reachable.
 *
 * `wx` is O_CREAT|O_EXCL, so exactly one wins. A lock left behind by a dead
 * daemon is detected through the pid it holds and removed, or the first crash
 * would wedge the socket forever.
 */
function acquireTakeoverLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      let holder = null;
      try { holder = Number(fs.readFileSync(lockPath, 'utf8').trim()); } catch { /* lock file unreadable: no known holder */ }
      if (holder && holder !== process.pid && pidAlive(holder)) return false;
      try { fs.unlinkSync(lockPath); } catch { return false; }
    }
  }
  return false;
}

function releaseTakeoverLock() {
  let holder = null;
  try { holder = Number(fs.readFileSync(lockPath, 'utf8').trim()); } catch { return; }
  if (holder !== process.pid) return;
  try { fs.unlinkSync(lockPath); } catch { /* file may already be gone */ }
}

/**
 * Verdict on whoever already owns the socket. THREE outcomes, not two.
 *
 * The missing distinction was between "silent because it is dead" and "silent
 * because the machine is on its knees". `probeBridge` reports `timeout` in both
 * cases, and this function treated them the same: it killed the recorded owner,
 * unlinked the socket and listened in its place. Under load every new daemon
 * did that to the previous one.
 *
 * Measured 2026-08-13: 1612 daemons on one socket, all alive, none reachable,
 * 36 GB of swap on a 32 GB machine, load 644. A 1.5s probe timeout on a machine
 * at load 400 is not a death certificate — the owner had ACCEPTED the
 * connection, it just had no CPU left to answer.
 */
async function checkExistingBridge() {
  let recordedPid = null;
  try { if (fs.existsSync(pidPath)) recordedPid = Number(fs.readFileSync(pidPath, 'utf8').trim()); } catch { /* pid file missing or unreadable: no recorded owner */ }
  const probe = await probeBridge();
  if (probe.ok) return 'healthy';

  const ownerAlive = !!recordedPid && recordedPid !== process.pid && pidAlive(recordedPid);

  // The owner is alive and accepted our connection: slow, not dead. Step aside.
  // Whoever spawned us will retry connecting to IT, which is what we want,
  // instead of evicting it and becoming the next one to be evicted.
  if (probe.reason === 'timeout' && ownerAlive) return 'busy';

  // ANCHE SENZA UN PID REGISTRATO. Un `timeout` non e' silenzio: la connessione
  // e' stata ACCETTATA, quindi su quel socket c'e' un processo in ascolto,
  // qualunque cosa dica (o non dica) il file dei pid. Un socket morto non
  // accetta: da' `connect-error` (ECONNREFUSED), che e' il caso in cui subentrare
  // e' giusto.
  //
  // Senza questa riga c'era una finestra stretta ma reale, misurata il 24/08
  // facendo correre cinque daemon sullo stesso socket: il vincitore scrive il
  // pid DENTRO il callback di `listen()`, quindi fra `listen()` e
  // `writeFileSync(pidPath)` esiste un istante in cui il socket accetta gia' e
  // il pid file non c'e'. Un daemon che sondava li' dentro otteneva `timeout`
  // con `ownerAlive` falso, cadeva in `free`, faceva `unlink` del socket vivo e
  // si metteva in ascolto al suo posto: DUE processi «Listening» sullo stesso
  // path, nessuno dei due raggiungibile da chi si collega dopo. Osservato:
  // 2 fallimenti su 12 esecuzioni del caso «five daemons racing», con due
  // righe `Listening` nello stesso log e nessun `unreachable`.
  //
  // Il rischio opposto (uscire quando invece si doveva subentrare) non si
  // aggrava: se davvero non ascolta nessuno la sonda torna `connect-error`, non
  // `timeout`, e la riga sotto continua a valere. Chi ci ha lanciati riprova a
  // collegarsi, che e' quello che deve succedere quando qualcuno c'e' gia'.
  if (probe.reason === 'timeout') return 'busy';

  if (ownerAlive) {
    console.error(`[AI Bridge] Recorded owner ${recordedPid} unreachable (${probe.reason}). SIGTERM.`);
    try { process.kill(recordedPid, 'SIGTERM'); } catch { /* process may already have exited */ }
    await new Promise((r) => setTimeout(r, 1000));
    if (pidAlive(recordedPid)) { try { process.kill(recordedPid, 'SIGKILL'); } catch { /* process may already have exited */ } }
  }
  try { fs.unlinkSync(socketPath); } catch { /* file may already be gone */ }
  try { fs.unlinkSync(pidPath); } catch { /* file may already be gone */ }
  return 'free';
}

// Reap store files whose session is gone and whose file is older than retention.
function sweepStore() {
  let names = [];
  try { names = fs.readdirSync(storeDir); } catch { return; }
  const liveFiles = new Set([...sessions.values()].map((s) => path.basename(s.storePath)));
  const now = Date.now();
  for (const name of names) {
    // `.ndjson.dying-<pid>`: the store of a child killed and replaced. It is
    // unlinked when that child exits, but a daemon that shuts down first
    // leaves it behind, and it must age out like any other store.
    if (!/\.ndjson(\.dying-\d+)?$/.test(name) || liveFiles.has(name)) continue;
    const p = path.join(storeDir, name);
    try { if (now - fs.statSync(p).mtimeMs > RETENTION_MS) fs.unlinkSync(p); } catch { /* store file may have vanished: retried on the next sweep */ }
  }
}

async function start() {
  // Take the lock BEFORE inspecting the incumbent, because that inspection is
  // exactly what unlinks the socket: two daemons walking through it together
  // both end up listening on different files with the same name.
  if (!acquireTakeoverLock()) {
    console.error(`[AI Bridge] Another daemon is already taking over ${socketPath} — exiting.`);
    process.exit(1);
  }

  const verdict = await checkExistingBridge();
  if (verdict === 'healthy') {
    releaseTakeoverLock();
    console.error(`[AI Bridge] Another healthy bridge already on ${socketPath}`);
    process.exit(1);
  }
  if (verdict === 'busy') {
    releaseTakeoverLock();
    console.error(`[AI Bridge] Owner of ${socketPath} is alive but slow to answer. NOT evicting it — exiting so callers reconnect to it.`);
    process.exit(1);
  }

  const server = net.createServer((socket) => {
    clients.add(socket);
    connectedAt.set(socket, Date.now());
    let lineBuffer = '';
    // One decoder per socket: a chunk can end inside a UTF-8 character, and
    // decoding chunks one by one turned it into U+FFFD. A native turn's whole
    // history travels in one write frame, so the model got the damage back in
    // every later turn.
    const decoder = new StringDecoder('utf8');
    socket.on('data', (chunk) => {
      lineBuffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let nl;
      while ((nl = lineBuffer.indexOf('\n')) !== -1) {
        const line = lineBuffer.slice(0, nl); lineBuffer = lineBuffer.slice(nl + 1);
        let parsed = null;
        try { parsed = JSON.parse(line); } catch (e) { sendTo(socket, { type: 'error', error: e.message }); continue; }
        try { handleMessage(parsed, socket); }
        catch (e) { replyTo(socket, parsed, { type: 'error', error: e.message, id: parsed?.id }); }
      }
    });
    const drop = () => { clients.delete(socket); connectedAt.delete(socket); serverPids.delete(socket); for (const s of sessions.values()) s.attached.delete(socket); };
    socket.on('close', drop);
    socket.on('error', drop);
    // 'end' is the client hanging up, and it is the one event Bun is sure to
    // give. With frames still queued for a client that has gone, Bun (1.3.8)
    // emits 'end' and then neither 'finish' nor 'close': the socket reads
    // closed, `drop` never runs, and the orphan monitor counts the corpse as a
    // server that came back. Nine test daemons were still alive twelve hours
    // on (25/09). The protocol has no use for a half-open client, so hanging up
    // is leaving.
    socket.on('end', () => { drop(); socket.destroy(); });
  });

  // IL PID PRIMA DI `listen()`, non dentro il suo callback.
  //
  // Scriverlo dopo lasciava una finestra in cui il socket accetta gia' e il
  // file non esiste: chi sondava li' dentro vedeva un `timeout` senza un owner
  // registrato, concludeva che il socket fosse abbandonato e subentrava a un
  // processo vivo. `checkExistingBridge` ora regge lo stesso quel caso (un
  // `timeout` prova che qualcuno ascolta), ma quella e' la rete: qui si toglie
  // di mezzo la finestra.
  //
  // Se `listen()` fallisce il file resta scritto per un istante: il gestore di
  // `error` qui sotto lo cancella prima di uscire. Prima non doveva farlo,
  // perche' il pid nasceva solo a `listen()` riuscita; anticipandolo, quella
  // pulizia diventa necessaria, altrimenti un daemon che non e' mai partito
  // lascia in giro un pid che dice il contrario.
  fs.writeFileSync(pidPath, String(process.pid));

  server.listen(socketPath, () => {
    releaseTakeoverLock();
    console.error(`[AI Bridge] Listening on ${socketPath} (PID ${process.pid}), store ${storeDir}`);
  });
  server.on('error', (err) => {
    console.error(`[AI Bridge] Server error: ${err.message}`);
    // Il pid l'abbiamo scritto PRIMA di listen(): se non siamo partiti, non
    // deve restare a dire che questo processo possiede il socket.
    try { fs.unlinkSync(pidPath); } catch { /* file may already be gone */ }
    releaseTakeoverLock();
    process.exit(1);
  });

  setInterval(sweepStore, SWEEP_EVERY_MS).unref();

  function shutdown(signal) {
    console.error(`[AI Bridge] ${signal} — shutting down, killing ${sessions.size} session(s).`);
    for (const s of [...sessions.values(), ...dying]) { try { s.child?.kill('SIGTERM'); } catch { /* process may already have exited */ } try { fs.closeSync(s.storeFd); } catch { /* fd may already be closed */ } }
    for (const h of poolHosts) { try { h.child.kill('SIGTERM'); } catch { /* process may already have exited */ } }
    sessions.clear();
    dying.clear();
    server.close();
    try { fs.unlinkSync(socketPath); } catch { /* file may already be gone */ }
    try { fs.unlinkSync(pidPath); } catch { /* file may already be gone */ }
    releaseTakeoverLock();
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Survive server restarts (same intent as pty-bridge): once the spawner is
  // gone, exit only if NO server reconnects within the grace window — a
  // reconnecting server keeps the surviving `claude` children alive, which is
  // the whole point of being detached.
  //
  // Orphanhood is decided on `--parent-pid`, NOT on `process.ppid`: under Bun
  // (which is what `ai-bridge-client.ts` spawns us with) `process.ppid` is
  // captured once and never refreshed after reparenting to init, so the
  // `process.ppid === 1` test this monitor used to do was never true and the
  // monitor never fired. pty-bridge.mjs got away with the same code only
  // because it runs under node, where ppid does update; bridge.rs calls
  // libc::getppid() per tick. `--parent-pid` needs no runtime to cooperate.
  // Env override exists so the test can exercise the real monitor without
  // sitting through 90s; production never sets it.
  const ORPHAN_GRACE_MS = Number(process.env.TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS) || 90_000;
  // UNA SONDA NON È UN SERVER. `checkExistingBridge()` di ogni bridge che prova a
  // nascere si connette qui, aspetta un pong e chiude: circa un secondo. Il
  // monitor azzerava la scadenza a QUALSIASI connessione, quindi bastava che
  // qualcuno continuasse a provare a spawnare per rendere l'orfano immortale.
  // Misurato il 2026-08-14 proprio qui, in ai-bridge/daemon.log: «Parent died …
  // exit in 90s» e «Server reconnected» alternate all'infinito, con il pid 41214
  // ancora vivo dopo 12 minuti, padre morto e zero peer sul socket. Solo un
  // client attaccato da almeno REAL_CLIENT_MS è un server riagganciato, e si
  // misura sul singolo collegamento: due sonde diverse a due tick consecutivi
  // non sono un server che è rimasto.
  const REAL_CLIENT_MS = Number(process.env.TOPICS_AI_BRIDGE_REAL_CLIENT_MS) || 5_000;
  // How often the orphan monitor fires. Production default 5s; tests can shrink
  // it via TOPICS_AI_BRIDGE_MONITOR_TICK_MS to avoid sitting through full ticks.
  const AI_MONITOR_TICK_MS = Number(process.env.TOPICS_AI_BRIDGE_MONITOR_TICK_MS) || 5_000;
  let orphanDeadline = null;
  let orphanExtended = false;
  // THE SERVER WE OUTLIVE: the one that spawned us, then the one that came back.
  //
  // Tolerating a reconnected server is not enough. Until 25/09 an orphan stayed
  // up only while that server was ATTACHED, so each of its disconnects restarted
  // the 90 s: a server whose loop stood still for minutes, with its socket
  // recycled and its reconnect stuck behind the block, lost every CLI it had
  // while it was alive all along (card 51fb9359). A server that says its pid in
  // its pings is adopted, and from then on it is ITS death that counts.
  let guardianPid = parentPid;
  setInterval(() => {
    // No --parent-pid (hand-started daemon): nothing to outlive, the idle
    // timeout below is the only thing that will ever retire us.
    const orphaned = guardianPid !== null && !pidAlive(guardianPid);
    if (!orphaned) { orphanDeadline = null; orphanExtended = false; return; }
    const now = Date.now();
    const settledClients = [...clients].filter((c) => now - (connectedAt.get(c) ?? now) >= REAL_CLIENT_MS);
    const heir = settledClients.map((c) => serverPids.get(c)).find((pid) => pid && pidAlive(pid));
    if (heir) {
      console.error(`[AI Bridge] Server ${guardianPid} is gone, ${heir} came back: adopting it, sessions preserved.`);
      guardianPid = heir;
      orphanDeadline = null;
      orphanExtended = false;
      return;
    }
    const settled = settledClients.length > 0;
    if (settled) {
      if (orphanDeadline !== null) {
        console.error('[AI Bridge] Server reconnected after parent death — staying alive, sessions preserved.');
        orphanDeadline = null;
        orphanExtended = false;
      }
      return;
    }
    if (orphanDeadline === null) {
      orphanDeadline = now + ORPHAN_GRACE_MS;
      console.error(`[AI Bridge] Parent died (was ${guardianPid}), no server connected — exit in ${ORPHAN_GRACE_MS / 1000}s unless one reconnects.`);
      return;
    }
    if (now < orphanDeadline) return;
    if (clients.size > 0 && !orphanExtended) {
      // Scaduta con qualcuno attaccato da poco: UNA proroga, lunga abbastanza da
      // farlo diventare `settled` se è davvero un server. Poi si chiude comunque:
      // sonde che si sovrappongono non devono valere l'immortalità.
      orphanExtended = true;
      orphanDeadline = now + REAL_CLIENT_MS * 2;
      return;
    }
    console.error('[AI Bridge] No server reconnected within grace — shutting down.');
    shutdown('ORPHAN_ABANDONED');
  }, AI_MONITOR_TICK_MS).unref();

  // Backstop for daemons no parent check can ever retire: a crashed/timed-out
  // `bun test` never runs its afterAll, and its socket path embeds the test
  // runner's PID, so nothing will reconnect to that path — ever. Same for a
  // daemon whose worktree was reaped by worktree-gc (the socket path hashes the
  // cwd). Those were the bulk of the 28 strays found in the wild, and their
  // signature is exactly this: no sessions, no clients, indefinitely.
  //
  // Deliberately much longer than ORPHAN_GRACE_MS: this fires on a LIVE parent
  // too, so it must never race a server that is merely idle between turns.
  let idleSince = Date.now();
  setInterval(() => {
    if (clients.size > 0 || sessions.size > 0) { idleSince = Date.now(); return; }
    if (Date.now() - idleSince < IDLE_EXIT_MS) return;
    console.error(`[AI Bridge] Idle ${IDLE_EXIT_MS / 60_000}min with no clients and no sessions — shutting down.`);
    shutdown('IDLE');
  }, 60_000).unref();
}

start();
