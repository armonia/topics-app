// Pooled hosts of the AI broker (`ai-bridge.mjs`, protocol 5).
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
import fs from 'node:fs';
import { spawn } from 'node:child_process';

export function createPool({ sessions, emit, broadcast, sendTo, replyTo, replayTo, buildEnv, realHome, killGraceMs }) {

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
    const t = setTimeout(() => { try { if (host.alive) host.child.kill('SIGKILL'); } catch { /* process may already have exited */ } }, killGraceMs + 3_000);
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


  return {
    spawn: spawnPooled,
    write: writePooled,
    kill: killPooled,
    shutdown() { for (const h of poolHosts) { try { h.child.kill('SIGTERM'); } catch { /* process may already have exited */ } } },
  };
}
