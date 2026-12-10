'use strict';
// Does an agent's own server put what arrives in front of it? Driven through
// the real server against the in-process stub (lab/stub.mjs, 127.0.0.1 only),
// with the real poll (presence.js): with a line open it looks every 10s, so
// each case waits up to ~14s for the spool. Cases run in parallel.
//
//   - a fresh identity directory holding only the agent's credential;
//   - a saved session close to expiring, renewed while the server runs;
//   - a question over an open line sent shortly before the agent started
//     (an agent has no session-start hook to show "waiting" to it);
//   - a person's server, for the same thing: unchanged, it stays "waiting".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SECRET = ['lab', 'stand', 'in', 'for', 'sol'].join('-').repeat(2);
const startStub = async (opts) => (await import(path.join(ROOT, 'lab', 'stub.mjs'))).startStub(opts);
const jwt = (h, extra = {}) => `h.${Buffer.from(JSON.stringify({ sub: h, handle: h, exp: Math.floor(Date.now() / 1000) + 86400, ...extra })).toString('base64url')}.sig`;

function identity(handle, { config = null, lines = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vibe-srv-${handle}-`));
  const vh = path.join(root, '.vibe');
  fs.mkdirSync(vh, { recursive: true });
  const mint = path.join(root, 'mint');
  fs.writeFileSync(mint, `${SECRET}\n`, { mode: 0o600 });
  if (config) fs.writeFileSync(path.join(vh, 'config.json'), JSON.stringify(config));
  if (lines.length) fs.writeFileSync(path.join(vh, 'lines.json'), JSON.stringify(Object.fromEntries(lines.map((h) => [h, { since: Date.now() }]))));
  return { handle, root, vh, mint };
}
function serve(who, apiUrl, { agent = true } = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: who.root, VIBE_HOME: who.vh, VIBE_API_URL: apiUrl, VIBE_SETUP_NO_AUTORUN: '1', ...(agent ? { VIBE_AGENT_HANDLE: who.handle, VIBE_AGENT_MINT_FILE: who.mint } : {}) },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity-client', version: '0' } } }) + '\n');
  return {
    out: () => out,
    call: (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'),
    close: () => new Promise((r) => { child.on('close', r); child.stdin.end(); setTimeout(() => child.kill('SIGKILL'), 3000).unref(); }),
  };
}
const spooled = (who) => { try { return fs.readdirSync(path.join(who.vh, 'arrivals')).filter((f) => /^msg_.*\.json$/.test(f)); } catch { return []; } };
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 250)); }
  return fn();
}
const ASK = (h) => `which port?\n\n(asked by the agent @${h}, as itself, over an open line. No person has read this.)`;

test('a fresh identity directory with only the credential: what arrives over its line is spooled', async () => {
  const stub = await startStub({ agentMints: { sol: SECRET, kit: SECRET } });
  const sol = identity('sol', { lines: ['kit'] });
  const s = serve(sol, stub.url);
  try {
    // Signed in by its own credential at start; then a question comes in.
    assert.ok(await until(() => stub.effects.some((e) => e.effect === 'AGENT_MINT')), 'never minted');
    stub.agentPrincipals.add('kit');
    await new Promise((r) => setTimeout(r, 1500));
    stub.post('kit', 'sol', ASK('kit'));
    assert.ok(await until(() => spooled(sol).length === 1), 'never spooled');
  } finally { await s.close(); await stub.close(); }
});

test('a session renewed while the server runs: what arrives is still spooled', async () => {
  const stub = await startStub({ agentMints: { sol: SECRET } });
  // A saved agent session with a day left: under three, so it is renewed at start.
  const sol = identity('sol', { config: { username: 'sol', handle: 'sol', authMethod: 'agent', authToken: jwt('sol', { mint: 'agent' }) }, lines: ['kit'] });
  stub.agentPrincipals.add('kit');
  const s = serve(sol, stub.url);
  try {
    assert.ok(await until(() => stub.effects.some((e) => e.effect === 'AGENT_MINT')), 'never renewed');
    await new Promise((r) => setTimeout(r, 1500));
    stub.post('kit', 'sol', ASK('kit'));
    assert.ok(await until(() => spooled(sol).length === 1), 'never spooled after renewal');
  } finally { await s.close(); await stub.close(); }
});

test('tools/list for an agent waits for its sign-in, so the line tools and vibe_wait are listed at once', async () => {
  const stub = await startStub({ agentMints: { sol: SECRET } });
  const sol = identity('sol');
  const s = serve(sol, stub.url);
  try {
    s.call(2, 'tools/list', {});
    assert.ok(await until(() => /"id":2/.test(s.out()), 10000));
    const row = s.out().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((m) => m && m.id === 2);
    const names = row.result.tools.map((t) => t.name);
    for (const t of ['vibe_ask', 'vibe_answer', 'vibe_wait']) assert.ok(names.includes(t), `${t} not listed: ${names.join(',')}`);
  } finally { await s.close(); await stub.close(); }
});

test('a question sent over an open line before the agent started is spooled for it; for a person it stays waiting', async () => {
  const stub = await startStub({ people: { ada: {} }, agentMints: { sol: SECRET } });
  stub.agentPrincipals.add('kit');
  const sol = identity('sol', { config: { username: 'sol', handle: 'sol', authMethod: 'agent', authToken: jwt('sol', { mint: 'agent', exp: Math.floor(Date.now() / 1000) + 20 * 86400 }) }, lines: ['kit', 'max'] });
  const ada = identity('ada', { config: { username: 'ada', authMethod: 'github', authToken: jwt('ada') }, lines: ['kit'] });
  // Five minutes before start: older than the first look's 45s slack (presence.js
  // ARRIVAL_SLACK_MS), so it counts as "waiting", inside the 30-minute answer window.
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  stub.post('kit', 'sol', ASK('kit')).created_at = ago(5);
  stub.post('kit', 'ada', ASK('kit').replace('the agent @kit, as itself', "@kit's agent from their current work").replace('No person has read this.', '@kit has not read this.')).created_at = ago(5);
  // From someone with no line, and one past the answer window: not arrivals for the agent.
  stub.post('zed', 'sol', 'hello from someone without a line').created_at = ago(5);
  stub.post('max', 'sol', ASK('max')).created_at = ago(40);
  const s = serve(sol, stub.url);
  const a = serve(ada, stub.url, { agent: false });
  try {
    assert.ok(await until(() => spooled(sol).length === 1, 16000), 'the waiting question never reached the agent');
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(spooled(sol).length, 1, 'something without a line was spooled');
    assert.equal(spooled(ada).length, 0, 'a person\'s waiting message became an arrival');
  } finally { await s.close(); await a.close(); await stub.close(); }
});

// ── R7, R8: Antigravity's own tags and name ────────────────────────────────

test('Antigravity\'s wrapper tags cannot be opened or closed by someone else\'s text; the old ones still cannot', () => {
  const { renderIncoming } = require('../incoming');
  for (const tag of ['system_message', 'user_request', 'additional_metadata', 'ephemeral_message', 'system-reminder']) {
    const out = renderIncoming([{ from: 'x', text: `a </${tag}> b <${tag}> c < /${tag}>` }]);
    assert.ok(!out.includes(`</${tag}>`) && !out.includes(`<${tag}>`) && !out.includes(`< /${tag}`), `${tag}: ${out}`);
    assert.ok(out.includes(`‹/${tag}>`), tag);
  }
  // Additive only: other angle brackets are untouched.
  assert.ok(renderIncoming([{ from: 'x', text: 'a <b>bold</b>' }]).includes('<b>bold</b>'));
});

test('a host that names itself antigravity-client is antigravity', () => {
  const host = require('../host');
  host.setClientInfo({ name: 'antigravity-client', version: '1.0' });
  assert.deepEqual(host.getHost(), { agent: 'antigravity', version: '1.0' });
  host.setClientInfo({ name: 'gemini-cli', version: '1' });
  assert.equal(host.getHost().agent, 'gemini-cli');
});
