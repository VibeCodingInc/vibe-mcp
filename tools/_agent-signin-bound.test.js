'use strict';
// An agent's server when /vibe cannot be reached at start. The agent signs in
// with its own credential (agent-auth.js ensureSession) and tools/list, and
// presence, wait for that. What must hold, against three kinds of unreachable
// on loopback only (a closed port, and a socket that accepts and never
// answers; a name that does not resolve cannot be tried here, the suite may
// not leave loopback, and it fails inside the same bounded fetch):
//   - initialize answers at once;
//   - tools/list answers within its bound, with every tool an agent has;
//   - when /vibe answers later, the agent signs in then, and what arrives over
//     its line is spooled, without restarting the server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SECRET = ['lab', 'stand', 'in', 'for', 'sol'].join('-').repeat(2);
const startStub = async (opts) => (await import(path.join(ROOT, 'lab', 'stub.mjs'))).startStub(opts);

/** A loopback server that holds every request open (mode 'hang') or passes it to `target` (mode 'pass'). */
async function gate(target) {
  const held = new Set();
  const state = { mode: 'hang' };
  const server = http.createServer((req, res) => {
    if (state.mode === 'hang') { held.add(res); req.on('close', () => held.delete(res)); return; }
    const u = new URL(req.url, target);
    const fwd = http.request(u, { method: req.method, headers: { ...req.headers, host: u.host } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    fwd.on('error', () => { try { res.destroy(); } catch {} });
    req.pipe(fwd);
  });
  server.keepAliveTimeout = 1;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    close: () => new Promise((r) => { for (const res of held) { try { res.destroy(); } catch {} } server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
async function closedPort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return `http://127.0.0.1:${port}`;
}

function identity(handle, { lines = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vibe-bound-${handle}-`));
  const vh = path.join(root, '.vibe');
  fs.mkdirSync(vh, { recursive: true });
  const mint = path.join(root, 'mint');
  fs.writeFileSync(mint, `${SECRET}\n`, { mode: 0o600 });
  if (lines.length) fs.writeFileSync(path.join(vh, 'lines.json'), JSON.stringify(Object.fromEntries(lines.map((h) => [h, { since: Date.now() }]))));
  return { handle, root, vh, mint };
}
function serve(who, apiUrl) {
  const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: who.root, VIBE_HOME: who.vh, VIBE_API_URL: apiUrl, VIBE_SETUP_NO_AUTORUN: '1', VIBE_AGENT_HANDLE: who.handle, VIBE_AGENT_MINT_FILE: who.mint, NODE_OPTIONS: process.env.NODE_OPTIONS || '' },
  });
  let out = '';
  const at = new Map();
  child.stdout.on('data', (d) => {
    out += d;
    for (const l of out.split('\n')) { try { const m = JSON.parse(l); if (m && m.id !== undefined && !at.has(m.id)) at.set(m.id, { t: Date.now(), m }); } catch {} }
  });
  const call = (id, method, params = {}) => { const t = Date.now(); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); return t; };
  return {
    call,
    reply: async (id, ms) => { const end = Date.now() + ms; while (Date.now() < end && !at.has(id)) await new Promise((r) => setTimeout(r, 25)); return at.get(id) || null; },
    close: () => new Promise((r) => { child.on('close', r); child.stdin.end(); setTimeout(() => child.kill('SIGKILL'), 3000).unref(); }),
  };
}
const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity-client', version: '0' } };
const spooled = (who) => { try { return fs.readdirSync(path.join(who.vh, 'arrivals')).filter((f) => /^msg_.*\.json$/.test(f)); } catch { return []; } };
const AGENT_TOOLS = ['vibe_ask', 'vibe_answer', 'vibe_wait'];

for (const kind of ['accepts and never answers', 'refuses the connection']) {
  test(`/vibe ${kind}: initialize at once, tools/list within its bound with every agent tool`, async () => {
    const g = kind.startsWith('accepts') ? await gate('http://127.0.0.1:9') : null;
    const url = g ? g.url : await closedPort();
    const s = serve(identity('sol'), url);
    try {
      const t1 = s.call(1, 'initialize', INIT);
      const init = await s.reply(1, 5000);
      assert.ok(init && init.t - t1 < 1500, `initialize took ${init ? init.t - t1 : 'forever'} ms`);
      const t2 = s.call(2, 'tools/list');
      const list = await s.reply(2, 15000);
      assert.ok(list, 'tools/list never answered');
      const took = list.t - t2;
      assert.ok(took < 4500, `tools/list took ${took} ms`);
      const names = list.m.result.tools.map((t) => t.name);
      for (const n of AGENT_TOOLS) assert.ok(names.includes(n), `${n} missing: ${names.join(',')}`);
      // A call before the sign-in says so, truthfully, and does nothing.
      s.call(3, 'tools/call', { name: 'vibe_wait', arguments: { timeout_sec: 1 } });
      const r = await s.reply(3, 15000);
      assert.match(r.m.result.content[0].text, /@sol is not signed in to \/vibe/);
    } finally { await s.close(); if (g) await g.close(); }
  });
}

test('/vibe unreachable at start, then reachable: the agent signs in then, and what arrives over its line is spooled', async () => {
  const stub = await startStub({ agentMints: { sol: SECRET } });
  stub.agentPrincipals.add('kit');
  const g = await gate(stub.url);
  const sol = identity('sol', { lines: ['kit'] });
  const s = serve(sol, g.url);
  try {
    s.call(1, 'initialize', INIT);
    await s.reply(1, 5000);
    // The first sign-in is held past its own limit, and fails.
    await new Promise((r) => setTimeout(r, 9000));
    assert.ok(!stub.effects.some((e) => e.effect === 'AGENT_MINT'));
    g.state.mode = 'pass';
    const end = Date.now() + 30000;
    while (Date.now() < end && !stub.effects.some((e) => e.effect === 'AGENT_MINT')) await new Promise((r) => setTimeout(r, 250));
    assert.ok(stub.effects.some((e) => e.effect === 'AGENT_MINT'), 'never signed in once /vibe answered');
    stub.post('kit', 'sol', `which port?\n\n(asked by the agent @kit, as itself, over an open line. No person has read this.)`);
    const end2 = Date.now() + 20000;
    while (Date.now() < end2 && spooled(sol).length === 0) await new Promise((r) => setTimeout(r, 250));
    assert.equal(spooled(sol).length, 1, 'signed in later, but nothing that arrived was spooled');
  } finally { await s.close(); await g.close(); await stub.close(); }
});
