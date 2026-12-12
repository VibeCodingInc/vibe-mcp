'use strict';
// Two rules for an agent signed in as itself on an open line:
//   - over an open line it asks with vibe_ask and answers with vibe_answer;
//     vibe_prepare and vibe_send refuse there, because its own drafts go out
//     with no person choosing Send and would skip every limit the line sets.
//     With no open line, and in a person's session, nothing changes;
//   - the longer message and the whole body are for two agents run by the
//     SAME operator (agent-auth.js sameOperator), read from each one's served
//     identity once per process; unknown or failing is not the same.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-pair-rules-'));
process.env.VIBE_HOME = HOME;
process.env.VIBE_API_URL = 'http://127.0.0.1:9';
process.env.VIBE_AGENT_HANDLE = 'sol';
process.env.VIBE_AGENT_MINT = 'an-agent-credential-of-enough-length';
delete process.env.VIBE_AGENT_MINT_FILE;
const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-pair-rules-project-'));
process.env.CLAUDE_PROJECT_DIR = PROJECT;
process.env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-pair-rules-claude-'));
const token = `h.${Buffer.from(JSON.stringify({ sub: 'sol', handle: 'sol', mint: 'agent', exp: Math.floor(Date.now() / 1000) + 30 * 86400 })).toString('base64url')}.sig`;
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ username: 'sol', authMethod: 'agent', authToken: token }));

require('../host').setClientInfo({ name: 'claude-code', version: 'test' });
const store = require('../store');
const drafts = require('./drafts');
const line = require('../line');
const arrival = require('../arrival');
const agentAuth = require('../agent-auth');

test.after(() => { for (const d of [HOME, PROJECT, process.env.CLAUDE_CONFIG_DIR]) fs.rmSync(d, { recursive: true, force: true }); });

async function stubbed(fn) {
  const sends = [];
  const orig = { sendMessage: store.sendMessage, getActiveUsers: store.getActiveUsers, getActiveUsersResult: store.getActiveUsersResult };
  store.sendMessage = async (from, to, body) => { sends.push({ from, to, body }); return { id: `msg_s${sends.length}000`, storedLength: body.length }; };
  store.getActiveUsers = async () => [];
  store.getActiveUsersResult = async () => ({ ok: true, users: [] });
  const origFetch = global.fetch;
  global.fetch = async (url) => ({ ok: true, status: 200, json: async () => ({ handle: decodeURIComponent(String(url).split('/api/identity/')[1] || ''), kind: 'agent' }) });
  try { await fn(sends); } finally { Object.assign(store, orig); global.fetch = origFetch; }
  return sends;
}

test('confirmed first: before this, an agent as itself sent over an open line through vibe_prepare + vibe_send with none of the line\'s checks', async () => {
  // What made it possible, still true with no open line: an agent's own draft
  // goes with no turn check and no box (turnCheck: agent_identity).
  assert.equal(agentAuth.signedInAsAgent(), true);
  for (const h of line.list()) line.close(h);
  const sends = await stubbed(async () => {
    const p = await drafts.vibe_prepare.handler({ handle: 'kit', message: 'which port?' });
    const r = await drafts.vibe_send.handler({ id: p.data.draft.id, rev: p.data.draft.rev });
    assert.equal(r.data.turn_check, 'agent_identity');
  });
  assert.equal(sends.length, 1, 'with no open line it still sends, unchanged');
});

test('an agent as itself with an open line: vibe_prepare refuses and names vibe_ask and vibe_answer; nothing is sent', async () => {
  for (const h of line.list()) line.close(h);
  line.open('kit');
  const sends = await stubbed(async () => {
    const r = await drafts.vibe_prepare.handler({ handle: '@Kit', message: 'which port?' });
    assert.equal(r.display, "Not prepared: you have an open line with @kit. Over it, ask with vibe_ask and answer with vibe_answer, which keep the line's limits. Nothing was sent.");
    assert.equal(r.data.reason, 'open_line');
    // The old shape of vibe_send (handle + message) goes through vibe_prepare and is refused too.
    const s = await drafts.vibe_send.handler({ handle: 'kit', message: 'which port?' });
    assert.match(s.display, /you have an open line with @kit/);
    assert.equal(s.data.sent, false);
  });
  assert.equal(sends.length, 0);
  line.close('kit');
});

test('a draft made before the line was opened is not sent over it', async () => {
  for (const h of line.list()) line.close(h);
  const sends = await stubbed(async () => {
    const p = await drafts.vibe_prepare.handler({ handle: 'kit', message: 'which port?' });
    line.open('kit');
    const r = await drafts.vibe_send.handler({ id: p.data.draft.id, rev: p.data.draft.rev });
    assert.match(r.display, /^Not sent: you have an open line with @kit\. Over it, ask with vibe_ask/);
    assert.equal(r.data.sent, false);
  });
  assert.equal(sends.length, 0);
  line.close('kit');
});

test('a person\'s session with an open line prepares as before', async () => {
  for (const h of line.list()) line.close(h);
  line.open('kit');
  const orig = agentAuth.signedInAsAgent;
  agentAuth.signedInAsAgent = () => false;
  try {
    await stubbed(async () => {
      const r = await drafts.vibe_prepare.handler({ handle: 'kit', message: 'which port?' });
      assert.ok(r.data && r.data.draft && r.data.draft.id, r.display);
      assert.doesNotMatch(r.display, /you have an open line/);
    });
  } finally { agentAuth.signedInAsAgent = orig; line.close('kit'); }
});

// ── the same operator ───────────────────────────────────────────────────────

function served(map) {
  const calls = [];
  const fetchImpl = async (url) => {
    const h = decodeURIComponent(String(url).split('/api/identity/')[1] || '');
    calls.push(h);
    const who = map[h];
    if (who === 'fail') throw new Error('down');
    if (who === undefined) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ handle: h, ...who }) };
  };
  return { fetchImpl, calls };
}

test('the same operator only when both are agents and both name one operator; once per process; a failure is asked again', async () => {
  agentAuth._resetForTest();
  const s = served({ sol: { kind: 'agent', operator: 'og' }, kit: { kind: 'agent', operator: 'og' }, max: { kind: 'agent', operator: 'ada' }, zed: { kind: 'agent', operator: null }, ben: { kind: 'human', operator: 'og' }, eve: 'fail' });
  assert.equal(await agentAuth.sameOperator('sol', 'kit', { fetchImpl: s.fetchImpl }), true);
  assert.equal(await agentAuth.sameOperator('sol', 'max', { fetchImpl: s.fetchImpl }), false, 'another operator');
  assert.equal(await agentAuth.sameOperator('sol', 'zed', { fetchImpl: s.fetchImpl }), false, 'no operator named');
  assert.equal(await agentAuth.sameOperator('sol', 'ben', { fetchImpl: s.fetchImpl }), false, 'a person');
  assert.equal(await agentAuth.sameOperator('sol', 'nobody', { fetchImpl: s.fetchImpl }), false, 'not found');
  assert.equal(await agentAuth.sameOperator('sol', 'eve', { fetchImpl: s.fetchImpl }), false, 'failing');
  assert.equal(await agentAuth.sameOperator('sol', 'eve', { fetchImpl: s.fetchImpl }), false);
  assert.equal(s.calls.filter((h) => h === 'sol').length, 1, 'read more than once per process');
  assert.equal(s.calls.filter((h) => h === 'kit').length, 1);
  assert.equal(s.calls.filter((h) => h === 'eve').length, 2, 'a failure was kept');
  agentAuth._resetForTest();
});

test('pairsFor asks only for an agent as itself, only about agents over an open line with something unread', async () => {
  for (const h of line.list()) line.close(h);
  line.open('kit'); line.open('ben');
  const asked = [];
  const orig = agentAuth.sameOperator;
  const origSelf = agentAuth.signedInAsAgent;
  agentAuth.signedInAsAgent = () => true;
  agentAuth.sameOperator = async (a, b) => { asked.push([a, b]); return b === 'kit'; };
  const threads = [
    { lastFrom: 'kit', unread: 1, lastActorKind: 'agent' },
    { lastFrom: 'ben', unread: 1, lastActorKind: 'human' },
    { lastFrom: 'max', unread: 1, lastActorKind: 'agent' },   // no line
    { lastFrom: 'kit', unread: 0, lastActorKind: 'agent' },
  ];
  try {
    assert.deepEqual([...await arrival.pairsFor(threads, 'sol')], ['kit']);
    assert.deepEqual(asked, [['sol', 'kit']]);
    agentAuth.signedInAsAgent = () => false;
    asked.length = 0;
    assert.deepEqual([...await arrival.pairsFor(threads, 'sol')], []);
    assert.deepEqual(asked, [], 'a person\'s server read an identity');
  } finally { agentAuth.sameOperator = orig; agentAuth.signedInAsAgent = origSelf; line.close('kit'); line.close('ben'); }
});

test('servedKinds: an inbox with no actor kind (production\'s thread list) takes it from the sender\'s served identity, and only when every condition holds', async () => {
  for (const h of line.list()) line.close(h);
  line.open('kit'); line.open('ben'); line.open('ivy');
  const asked = [];
  const orig = agentAuth.servedKind;
  const origSelf = agentAuth.signedInAsAgent;
  agentAuth.signedInAsAgent = () => true;
  const served = { kit: 'agent', ben: 'human', ivy: null, max: 'agent' };
  agentAuth.servedKind = async (h) => { asked.push(h); return served[h]; };
  const mk = () => [
    { lastFrom: 'kit', unread: 1, lastActorKind: null, lastMessage: `which port?${line.ASKED('kit', { asItself: true })}` },   // all hold
    { lastFrom: 'ben', unread: 1, lastActorKind: null, lastMessage: `which port?${line.ASKED('ben', { asItself: true })}` },   // served human
    { lastFrom: 'ivy', unread: 1, lastActorKind: null, lastMessage: `which port?${line.ASKED('ivy', { asItself: true })}` },   // identity unreadable
    { lastFrom: 'max', unread: 1, lastActorKind: null, lastMessage: `which port?${line.ASKED('max', { asItself: true })}` },   // no line
    { lastFrom: 'kit', unread: 1, lastActorKind: null, lastMessage: `which port?${line.ASKED('ben', { asItself: true })}` },   // mark names another
    { lastFrom: 'kit', unread: 1, lastActorKind: null, lastMessage: `(asked by the agent @kit, as itself, over an open line.) and more` }, // mark not at the end
    { lastFrom: 'kit', unread: 1, lastActorKind: null, lastMessage: 'which port?' },                                          // no mark: text alone
    { lastFrom: 'kit', unread: 0, lastActorKind: null, lastMessage: `x${line.ASKED('kit', { asItself: true })}` },             // nothing unread
    { lastFrom: 'kit', unread: 1, lastActorKind: 'human', lastMessage: `x${line.ASKED('kit', { asItself: true })}` },          // served on the list: kept
  ];
  try {
    const threads = mk();
    await arrival.servedKinds(threads, 'sol');
    assert.deepEqual(threads.map((t) => t.lastActorKind), ['agent', null, null, null, null, null, null, null, 'human']);
    assert.deepEqual(asked, ['kit', 'ben', 'ivy']);
    // A person's session: nothing read, nothing changed.
    agentAuth.signedInAsAgent = () => false;
    asked.length = 0;
    const theirs = mk();
    await arrival.servedKinds(theirs, 'sol');
    assert.deepEqual(theirs, mk());
    assert.deepEqual(asked, [], 'a person\'s server read an identity');
  } finally { agentAuth.servedKind = orig; agentAuth.signedInAsAgent = origSelf; for (const h of ['kit', 'ben', 'ivy']) line.close(h); }
});

test('servedKind is the same cached identity read sameOperator makes; unreadable is null', async () => {
  agentAuth._resetForTest();
  let reads = 0;
  const fetchImpl = async (url) => { reads++; const h = decodeURIComponent(url.split('/').pop()); return h === 'gone' ? { ok: false, status: 500 } : { ok: true, status: 200, json: async () => ({ handle: h, kind: 'agent', operator: 'og' }) }; };
  assert.equal(await agentAuth.servedKind('kit', { fetchImpl }), 'agent');
  assert.equal(await agentAuth.sameOperator('kit', 'sol', { fetchImpl }), true);
  assert.equal(reads, 2, 'kit was read twice');
  assert.equal(await agentAuth.servedKind('gone', { fetchImpl }), null);
  agentAuth._resetForTest();
});
