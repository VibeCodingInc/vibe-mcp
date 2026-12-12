'use strict';
// vibe_wait (tools/wait.js): an agent signed in as itself, with nothing to
// do, holds the line until something arrives. What must hold:
//   - it returns a spooled arrival and claims it, once on this machine;
//   - it gives up plainly after the timeout, and says calling again keeps
//     holding the line;
//   - quiet means it does not wait;
//   - a person's session neither sees it nor can use it;
//   - the inbox poll stays fast while it waits, and a cancelled call stops.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-wait-'));
process.env.VIBE_HOME = HOME;
delete process.env.VIBE_AGENT_HANDLE;

const agentAuth = require('../agent-auth');
const arrival = require('../arrival');
const reach = require('../reach');
const wait = require('./wait');

const asAgent = (on) => {
  agentAuth._resetForTest();
  if (on) process.env.VIBE_AGENT_HANDLE = 'kit'; else delete process.env.VIBE_AGENT_HANDLE;
};
function put(id, extra = {}) {
  fs.mkdirSync(arrival.spoolDir(), { recursive: true });
  fs.writeFileSync(path.join(arrival.spoolDir(), `${id}.json`), JSON.stringify({ id, to: 'kit', from: 'sol', at: Date.now(), text: 'q', context: `context of ${id}`, line: `line ${id}`, ...extra }));
}
const clean = () => { try { fs.rmSync(arrival.spoolDir(), { recursive: true, force: true }); } catch {} };
/** A clock that only moves when the tool sleeps: the timeout path costs no real time. */
function fakeClock() {
  let t = 1_000_000;
  const slept = [];
  return { now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; }, slept };
}

test('a spooled arrival is returned and claimed; a claimed one is not returned again', async () => {
  asAgent(true); clean();
  put('msg_w0001');
  const r = await wait.handler({ timeout_sec: 5 }, { ...fakeClock(), noteActivity: () => {} });
  assert.equal(r.display, 'context of msg_w0001');
  assert.deepEqual(r.data, { waited: true, arrived: 1, ids: ['msg_w0001'] });
  assert.ok(arrival.isClaimed('msg_w0001'));
  const c = fakeClock();
  const again = await wait.handler({ timeout_sec: 3 }, { ...c, noteActivity: () => {} });
  assert.equal(again.data.arrived, 0);

  put('msg_w0002');
  assert.equal(arrival.claim('msg_w0002'), true, 'another presenter showed it first');
  const none = await wait.handler({ timeout_sec: 2 }, { ...fakeClock(), noteActivity: () => {} });
  assert.equal(none.data.arrived, 0, 'a row another presenter claimed was returned');
});

test('recovery reopens attempted announcements without changing claims or taking other rows', async () => {
  asAgent(true); clean();
  const now = Date.now();
  put('msg_lost', { at: now - 1000 });
  arrival.claim('msg_lost'); // The presenter crashed before delivering its output.
  put('msg_fresh', { at: now - 500 });
  put('msg_note', { at: now - 300, kind: 'told' });
  arrival.claim('msg_note');
  put('msg_old1', { at: now - 86400001 });
  arrival.claim('msg_old1');
  const r = await wait.handler({ recover_recent: true }, { now: () => now, noteActivity: () => {} });
  assert.deepEqual(r.data, { waited: false, recovered: 1, ids: ['msg_lost'] });
  assert.match(r.display, /may already have been seen/);
  assert.match(r.display, /context of msg_lost/);
  assert.ok(arrival.isClaimed('msg_lost'));
  assert.ok(!arrival.isClaimed('msg_fresh'));
  const normal = await wait.handler({ timeout_sec: 0 }, { now: () => now, noteActivity: () => {} });
  assert.deepEqual(normal.data.ids, ['msg_fresh']);
});

test('recovery is bounded, recent first, and respects quiet and cancellation', async () => {
  asAgent(true); clean();
  const now = Date.now();
  for (let i = 0; i < 4; i++) { put(`msg_r00${i}`, { at: now - i }); arrival.claim(`msg_r00${i}`); }
  const opts = { now: () => now, noteActivity: () => {} };
  const r = await wait.handler({ recover_recent: true }, opts);
  assert.deepEqual(r.data.ids, ['msg_r000', 'msg_r001', 'msg_r002']);
  const ctl = new AbortController(); ctl.abort();
  assert.equal((await wait.handler({ recover_recent: true }, { ...opts, signal: ctl.signal })).data.cancelled, true);
  reach.setQuiet(true);
  try { assert.equal((await wait.handler({ recover_recent: true }, opts)).data.quiet, true); }
  finally { reach.setQuiet(false); }
});

test('it returns as soon as something lands, not at the timeout', async () => {
  asAgent(true); clean();
  const c = fakeClock();
  let looks = 0;
  const r = await wait.handler({ timeout_sec: 120 }, {
    now: c.now,
    sleep: async (ms) => { await c.sleep(ms); if (++looks === 7) put('msg_w0003'); },
    noteActivity: () => {},
  });
  assert.equal(r.data.arrived, 1);
  assert.equal(c.slept.reduce((a, b) => a + b, 0), 7000, 'waited past the arrival');
});

test('the timeout says so plainly, with how to keep holding; bounds are 0 to 120 seconds, 60 by default', async () => {
  asAgent(true); clean();
  for (const [given, sec] of [[undefined, 60], [10, 10], [500, 120], [-3, 0], ['x', 60], [null, 60]]) {
    const c = fakeClock();
    const r = await wait.handler(given === undefined ? {} : { timeout_sec: given }, { ...c, noteActivity: () => {} });
    assert.equal(r.display, `Nothing arrived in ${sec} seconds. Calling vibe_wait again keeps holding the line.`, String(given));
    assert.equal(c.slept.reduce((a, b) => a + b, 0), sec * 1000, String(given));
  }
  // A real (short) wait, with the real sleep: the suite stays fast.
  const t0 = Date.now();
  const real = await wait.handler({ timeout_sec: 0.2 }, { noteActivity: () => {} });
  assert.equal(real.data.arrived, 0);
  assert.ok(Date.now() - t0 < 2000);
});

test('the inbox poll is kept at its fast cadence on every look', async () => {
  asAgent(true); clean();
  const presence = require('../presence');
  const orig = presence.noteActivity;
  let calls = 0;
  presence.noteActivity = () => { calls += 1; };
  try {
    const c = fakeClock();
    await wait.handler({ timeout_sec: 5 }, { now: c.now, sleep: c.sleep });
    assert.ok(calls >= 5, `noteActivity called ${calls} times in a 5s wait`);
  } finally { presence.noteActivity = orig; }
});

test('a cancelled call stops looking, and says so', async () => {
  asAgent(true); clean();
  const ctl = new AbortController();
  let looks = 0;
  const t0 = Date.now();
  const p = wait.handler({ timeout_sec: 120 }, { signal: ctl.signal, tickMs: 20, noteActivity: () => { looks += 1; } });
  setTimeout(() => ctl.abort(), 100);
  const r = await p;
  assert.equal(r.data.cancelled, true);
  assert.ok(Date.now() - t0 < 2000, 'kept waiting after the cancel');
  const at = looks;
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(looks, at, 'still looking after the call returned');
  put('msg_w0004');
  assert.ok(!arrival.isClaimed('msg_w0004'), 'a cancelled wait claimed a later arrival');
});

test('quiet: it says so and does not wait', async () => {
  asAgent(true); clean();
  reach.setQuiet(true);
  try {
    put('msg_w0005');
    const c = fakeClock();
    const r = await wait.handler({ timeout_sec: 60 }, { ...c, noteActivity: () => {} });
    assert.match(r.display, /^Quiet is on for this identity/);
    assert.equal(c.slept.length, 0);
    assert.ok(!arrival.isClaimed('msg_w0005'));
  } finally { reach.setQuiet(false); }
});

test('a person\'s session cannot use it', async () => {
  asAgent(false); clean();
  put('msg_w0006');
  const r = await wait.handler({ timeout_sec: 60 }, { ...fakeClock(), noteActivity: () => {} });
  assert.match(r.display, /^vibe_wait is for an agent signed in as itself/);
  assert.ok(!arrival.isClaimed('msg_w0006'), 'a person\'s call claimed an arrival');
});

// ── through the real server ─────────────────────────────────────────────────

const INDEX = path.join(__dirname, '..', 'index.js');
const DAY = 86400;
const jwt = (h, extra = {}) => `h.${Buffer.from(JSON.stringify({ sub: h, handle: h, exp: Math.floor(Date.now() / 1000) + 30 * DAY, ...extra })).toString('base64url')}.sig`;

/** A real server over stdio, kept open until close(): tool calls finish before it exits. */
function server({ agent = false } = {}) {
  const { spawn } = require('node:child_process');
  const vh = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-wait-rpc-')), '.vibe');
  fs.mkdirSync(vh, { recursive: true });
  fs.writeFileSync(path.join(vh, 'config.json'), JSON.stringify(agent
    ? { username: 'kit', handle: 'kit', authMethod: 'agent', authToken: jwt('kit', { mint: 'agent' }) }
    : { username: 'ada', authMethod: 'github', authToken: jwt('ada') }));
  const mint = path.join(path.dirname(vh), 'mint');
  fs.writeFileSync(mint, 'lab-stand-in-credential-for-kit\n', { mode: 0o600 });
  const child = spawn(process.execPath, [INDEX], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: path.dirname(vh), VIBE_HOME: vh, VIBE_API_URL: 'http://127.0.0.1:9', VIBE_SETUP_NO_AUTORUN: '1', ...(agent ? { VIBE_AGENT_HANDLE: 'kit', VIBE_AGENT_MINT_FILE: mint } : {}) },
  });
  const rows = [];
  let buf = '';
  const waiters = [];
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) { try { rows.push(JSON.parse(l)); } catch {} }
    for (const w of waiters.splice(0)) w();
  });
  const find = (id) => rows.find((r) => r.id === id);
  return {
    send: (...ms) => { for (const m of ms) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'); },
    get: find,
    async waitFor(id, ms = 15000) {
      const end = Date.now() + ms;
      while (!find(id) && Date.now() < end) await new Promise((r) => { waiters.push(r); setTimeout(r, 100); });
      return find(id);
    },
    close: () => new Promise((r) => { child.on('close', r); child.stdin.end(); setTimeout(() => child.kill('SIGKILL'), 5000).unref(); }),
  };
}
const INIT = { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };

test('listed, and in the instructions, only for an agent identity; a person\'s list and instructions are unchanged', async () => {
  const person = server();
  try {
    person.send(INIT, { id: 2, method: 'tools/list' }, { id: 3, method: 'tools/call', params: { name: 'vibe_wait', arguments: { timeout_sec: 0 } } });
    await person.waitFor(3);
    const names = person.get(2).result.tools.map((t) => t.name);
    assert.ok(names.includes('vibe_send') && !names.includes('vibe_wait'), names.join(','));
    assert.equal(person.get(1).result.instructions, require('../index').SERVER_INSTRUCTIONS);
    assert.doesNotMatch(person.get(1).result.instructions, /vibe_wait/);
    assert.match(person.get(3).result.content[0].text, /^vibe_wait is for an agent signed in as itself/);
  } finally { await person.close(); }

  const agent = server({ agent: true });
  try {
    agent.send(INIT, { id: 2, method: 'tools/list' }, { id: 3, method: 'tools/call', params: { name: 'vibe_wait', arguments: { timeout_sec: 0 } } });
    await agent.waitFor(3);
    assert.ok(agent.get(2).result.tools.map((t) => t.name).includes('vibe_wait'));
    assert.match(agent.get(1).result.instructions, /nothing else to do and is expecting an answer or a question over an open line, call vibe_wait/);
    assert.match(agent.get(1).result.instructions, /Never call it instead of doing the work in front of you\. When the task needs a decision that is not yours to make, ask whoever runs you with vibe_decision, and act on a decision only when it arrives as a go from them\.$/);
    assert.equal(agent.get(3).result.content[0].text, 'Nothing arrived in 0 seconds. Calling vibe_wait again keeps holding the line.');
  } finally { await agent.close(); }
});

test('over stdio, a cancelled vibe_wait gets no response and stops; the server goes on answering', async () => {
  const s = server({ agent: true });
  try {
    s.send(INIT, { id: 2, method: 'tools/call', params: { name: 'vibe_wait', arguments: { timeout_sec: 120 } } });
    await new Promise((r) => setTimeout(r, 500));
    s.send({ method: 'notifications/cancelled', params: { requestId: 2 } }, { id: 3, method: 'tools/call', params: { name: 'vibe_wait', arguments: { timeout_sec: 0 } } });
    assert.match((await s.waitFor(3)).result.content[0].text, /^Nothing arrived in 0 seconds/);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(s.get(2), undefined, 'a cancelled call was answered');
  } finally { await s.close(); }
});
