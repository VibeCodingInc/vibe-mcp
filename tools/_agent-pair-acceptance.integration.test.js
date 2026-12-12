'use strict';
// #115's acceptance, simulated locally (2026-12-12). Not the real thing: the
// real acceptance is two working sessions on two hosts doing one real task,
// which needs Seth's live gate. This is the same shape, end to end, against
// the in-process stub (lab/stub.mjs, 127.0.0.1 only):
//
//   one operator (@og) runs two agents as themselves (@sol, @kit), each with
//   its own VIBE_HOME, opens the line both ways and watches the pair
//   five linked ask-and-answer round trips, alternating who asks, each shown
//   once through vibe_wait, each answer linked to its question by reply_to
//   @sol asks for a decision (vibe_decision): nothing is sent
//   @og sees it in the digest and gives a go from the terminal: two separate
//   messages, the same words, one to each agent
//   both agents read the same go, each in its own thread, as information
//   no message is lost, nothing is marked read, no third session watches,
//   and every agent message is attributable (agent_self) and every go names
//   its request
//
// The thread list is production's shape (no actor, no reply_to on the newest
// message). The server's poll is replaced by what it does with what it reads
// (spool(), below, mirrors presence.js: served kinds, pairs, and the served
// operator only when a row looks like a go).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SECRET = { sol: ['lab', 'acceptance', 'sol'].join('-').repeat(3), kit: ['lab', 'acceptance', 'kit'].join('-').repeat(3) };
const startStub = async (opts) => (await import(path.join(ROOT, 'lab', 'stub.mjs'))).startStub(opts);
const jwt = (h) => `h.${Buffer.from(JSON.stringify({ sub: h, handle: h, exp: Math.floor(Date.now() / 1000) + 30 * 86400 })).toString('base64url')}.sig`;

function identity(handle, { agent = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vibe-accept-${handle}-`));
  const vh = path.join(root, '.vibe');
  fs.mkdirSync(vh, { recursive: true });
  const mint = path.join(root, 'mint');
  if (agent) fs.writeFileSync(mint, `${SECRET[handle]}\n`, { mode: 0o600 });
  else fs.writeFileSync(path.join(vh, 'config.json'), JSON.stringify({ username: handle, authToken: jwt(handle), authMethod: 'github', token: jwt(handle) }), { mode: 0o600 });
  return { handle, root, vh, mint, agent };
}
const envFor = (who, apiUrl, { asAgent = who.agent } = {}) => ({
  PATH: process.env.PATH, HOME: who.root, VIBE_HOME: who.vh, VIBE_API_URL: apiUrl, CI: '1', VIBE_SETUP_NO_AUTORUN: '1',
  NODE_OPTIONS: process.env.NODE_OPTIONS || '',
  ...(asAgent ? { VIBE_AGENT_HANDLE: who.handle, VIBE_AGENT_MINT_FILE: who.mint } : {}),
});
const cli = (who, apiUrl, args, opts) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(ROOT, 'cli.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: envFor(who, apiUrl, opts) });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => resolve({ code, out, err }));
});
function call(who, apiUrl, name, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], { stdio: ['pipe', 'pipe', 'pipe'], env: envFor(who, apiUrl) });
    let buf = ''; let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${name} for @${who.handle} timed out: ${err}`)); }, 30000);
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (const l of buf.split('\n')) {
        let m; try { m = JSON.parse(l); } catch { continue; }
        if (m.id === 2) { clearTimeout(timer); child.stdin.end(); resolve(m.result ? m.result.content[0].text : JSON.stringify(m.error)); }
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity', version: '0' } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
}
function spool(who, apiUrl) {
  const req = (m) => JSON.stringify(path.join(ROOT, m));
  const script = `
    const authStore = require(${req('auth-store')}); authStore.hydrate();
    const store = require(${req('store')});
    const arrival = require(${req('arrival')});
    const operator = require(${req('operator')});
    const auth = require(${req('agent-auth')});
    (async () => {
      const me = authStore.getHandle();
      const threads = (await store.getInboxResult(me)).threads || [];
      await arrival.servedKinds(threads, me);
      const pairs = await arrival.pairsFor(threads, me);
      const myOperator = threads.some((t) => operator.parseGo(t.lastMessage)) ? await auth.operatorOf(me) : null;
      process.stdout.write(JSON.stringify(arrival.record(threads, me, { pairs, myOperator })));
    })().catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], env: envFor(who, apiUrl) });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', (code) => { clearTimeout(timer); if (code !== 0) reject(new Error(err)); else resolve(JSON.parse(out)); });
  });
}

test('acceptance, simulated: five linked round trips across two agents, a decision asked, one go read by both, nothing lost', { timeout: 240000 }, async () => {
  const stub = await startStub({ people: { og: {} }, agentMints: { sol: SECRET.sol, kit: SECRET.kit } });
  try {
    const sol = identity('sol'); const kit = identity('kit'); const og = identity('og', { agent: false });
    for (const who of [sol, kit]) assert.equal((await cli(who, stub.url, ['agent', 'signin'])).code, 0);
    for (const agent of ['sol', 'kit']) stub.grants.push({ grant_id: `g_${agent}`, operator: 'og', agent_handle: agent, scope: ['messages:send'], expires_at: new Date(Date.now() + 86400000).toISOString(), revoked_at: null });
    assert.match((await cli(sol, stub.url, ['trust', '@kit'], { asAgent: false })).out, /may now ask @kit/);
    assert.match((await cli(kit, stub.url, ['trust', '@sol'], { asAgent: false })).out, /may now ask @sol/);

    // ── five linked round trips ──────────────────────────────────────────
    const shownIds = [];
    for (let i = 1; i <= 5; i++) {
      const [asker, answerer] = i % 2 ? [sol, kit] : [kit, sol];
      const q = `Round ${i}: which commit has the gateway fix, and is it on staging? (token Q${i}Z)`;
      assert.match(await call(asker, stub.url, 'vibe_ask', { handle: answerer.handle, question: q, wait_seconds: 0 }), /^Asked @/);
      const ask = stub.effects.filter((e) => e.effect === 'SEND').at(-1);
      const rows = await spool(answerer, stub.url);
      assert.equal(rows.length, 1, `round ${i}: the question was spooled once`);
      assert.equal(rows[0].id, ask.id);
      const gotQ = await call(answerer, stub.url, 'vibe_wait', { timeout_sec: 5 });
      assert.ok(gotQ.includes(`Q${i}Z`), `round ${i}: question shown: ${gotQ.slice(0, 200)}`);
      shownIds.push(ask.id);
      const a = `Round ${i}: fixed in c4da5d4a82272d217e684302705f44c379521d82, on staging since this morning. (token A${i}Z)`;
      assert.match(await call(answerer, stub.url, 'vibe_answer', { reply_to: ask.id, message: a }), /^Answered @/);
      const ans = stub.effects.filter((e) => e.effect === 'SEND').at(-1);
      assert.deepEqual([ans.reply_to, ans.linked], [ask.id, true], `round ${i}: answer linked to its question`);
      assert.equal((await spool(asker, stub.url)).length, 1, `round ${i}: the answer was spooled once`);
      const gotA = await call(asker, stub.url, 'vibe_wait', { timeout_sec: 5 });
      assert.ok(gotA.includes(`A${i}Z`), `round ${i}: answer shown`);
      // Never beside the wrong question: production serves no reply_to on the
      // thread list, and with more than one question open none is guessed.
      for (let j = 1; j <= 5; j++) if (j !== i) assert.ok(!gotA.includes(`Q${j}Z`), `round ${i}: answer shown beside round ${j}'s question`);
      shownIds.push(ans.id);
    }

    // ── a decision, asked by an agent: nothing is sent ───────────────────
    const sendsBefore = stub.effects.filter((e) => e.effect === 'SEND').length;
    const asked = await call(sol, stub.url, 'vibe_decision', { question: 'Roll the gateway fix to production today, or wait for the load test?', options: ['today', 'wait'] });
    const id = (asked.match(/\((d-[0-9a-f]{8})\)/) || [])[1];
    assert.ok(id, asked);
    assert.equal(stub.effects.filter((e) => e.effect === 'SEND').length, sendsBefore, 'a decision request sends nothing');

    // ── the operator: digest, then a go from the terminal ────────────────
    assert.equal((await cli(og, stub.url, ['pair', 'watch', sol.vh, kit.vh])).code, 0);
    const digest = (await cli(og, stub.url, ['pair', 'digest'])).out;
    assert.match(digest, /@sol and @kit: 5 asked, 5 answered, 1 decision waiting for you/);
    assert.match(digest, new RegExp(`Decision ${id} from @sol`));
    const noYes = await cli(og, stub.url, ['pair', 'go', id, 'Wait for the load test; draft the rollout, do not run it.']);
    assert.match(noYes.out, /Not sent\./, 'no terminal to say yes: nothing goes');
    assert.equal(stub.effects.filter((e) => e.effect === 'SEND').length, sendsBefore);
    assert.equal((await cli(og, stub.url, ['pair', 'go', id, 'Wait for the load test; draft the rollout, do not run it.', '--yes'])).code, 1, 'no blanket --yes');
    const shown = (noYes.out.match(/sha256 ([0-9a-f]{16})/) || [])[1];
    assert.ok(shown, 'the preview names the digest to confirm');
    const wrong = await cli(og, stub.url, ['pair', 'go', id, 'Wait for the load test; draft the rollout, do not run it.', '--confirm', '0000000000000000']);
    assert.match(wrong.out, /does not match[\s\S]*Not sent\./, 'a confirmation must name the words seen');
    assert.equal(stub.effects.filter((e) => e.effect === 'SEND').length, sendsBefore);
    const go = await cli(og, stub.url, ['pair', 'go', id, 'Wait for the load test; draft the rollout, do not run it.', '--confirm', shown]);
    assert.equal(go.code, 0, go.err);
    assert.match(go.out, /Sent to @sol\.\nSent to @kit\./);
    const goSends = stub.effects.filter((e) => e.effect === 'SEND').slice(sendsBefore);
    assert.deepEqual(goSends.map((e) => [e.me, e.to]).sort(), [['og', 'kit'], ['og', 'sol']], 'two separate messages, one to each agent');
    assert.equal(goSends[0].body, goSends[1].body, 'the same words to both');
    assert.notEqual(goSends[0].idempotency_key, goSends[1].idempotency_key);
    assert.match(goSends[0].body, new RegExp(`\\(go from @og for decision ${id}, asked by @sol\\. Sent separately to @kit and @sol`));
    assert.equal((await cli(og, stub.url, ['pair', 'go', id, 'Wait for the load test; draft the rollout, do not run it.', '--confirm', shown])).code, 1, 'a go reaches each agent once');

    // ── both agents read the same go, each in its own thread ─────────────
    for (const who of [sol, kit]) {
      assert.equal((await spool(who, stub.url)).length, 1, `@${who.handle}: the go was spooled`);
      const read = await call(who, stub.url, 'vibe_wait', { timeout_sec: 5 });
      assert.match(read, new RegExp(`a decision from @og, who runs you, for request ${id} \\(asked by @sol\\)`), read.slice(0, 300));
      assert.match(read, /authorizes nothing beyond its words/);
      assert.match(read, /Wait for the load test; draft the rollout, do not run it\./);
      shownIds.push(goSends.find((e) => e.to === who.handle).id);
    }
    const solRequests = require('../operator').requests({ ...process.env, VIBE_HOME: sol.vh });
    assert.equal(solRequests.find((r) => r.id === id).state, 'decided');

    // ── nothing lost, nothing read, everything attributable ──────────────
    const sends = stub.effects.filter((e) => e.effect === 'SEND');
    assert.equal(sends.length, 12, '10 line messages and 2 go messages, nothing extra');
    for (const s of sends) assert.ok(shownIds.includes(s.id), `message ${s.id} to @${s.to} was never shown`);
    assert.equal(new Set(shownIds).size, shownIds.length, 'nothing shown twice');
    for (const s of sends.filter((e) => e.me !== 'og')) assert.equal(s.origin, 'agent_self');
    assert.ok(!stub.effects.some((e) => e.effect === 'READ_CURSOR'), 'nothing marked read');
    for (const who of [sol, kit]) {
      const dir = path.join(who.vh, 'arrivals');
      const shown = fs.readdirSync(dir).filter((f) => f.endsWith('.shown')).map((f) => f.slice(0, -6));
      for (const s of sends.filter((e) => e.to === who.handle)) assert.ok(shown.includes(s.id), `@${who.handle}: ${s.id} not claimed`);
    }
    const given = require('../operator').given({ ...process.env, VIBE_HOME: og.vh }).get(id);
    assert.ok(given.sent.sol && given.sent.kit, 'the operator\'s record names what went to whom');
  } finally { await stub.close(); }
});
