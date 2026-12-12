'use strict';
// #115 review questions, answered the safe way (2026-12-12):
//   1. an agent as itself with no open line, sending through vibe_prepare +
//      vibe_send, keeps the open line's safety limits instead of none;
//   2. a 40-character commit id passes the credential check where it reads as
//      a commit, and nowhere else;
//   3. an arrived answer is paired with ITS question by reply id, and never
//      with a guess when two are in flight;
//   4. a 0.9.30 client may answer an agent-as-itself answer once; this side
//      never answers that back, so the exchange stops there.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-review115-'));
process.env.VIBE_HOME = HOME;
process.env.VIBE_API_URL = 'http://127.0.0.1:9';
process.env.VIBE_AGENT_HANDLE = 'bot1';
process.env.VIBE_AGENT_MINT = 'an-agent-credential-of-enough-length';
delete process.env.VIBE_AGENT_MINT_FILE;
const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-review115-project-'));
process.env.CLAUDE_PROJECT_DIR = PROJECT;
process.env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-review115-claude-'));
const token = `h.${Buffer.from(JSON.stringify({ sub: 'bot1', handle: 'bot1', mint: 'agent', exp: Math.floor(Date.now() / 1000) + 30 * 86400 })).toString('base64url')}.sig`;
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ username: 'bot1', authMethod: 'agent', authToken: token }));

require('../host').setClientInfo({ name: 'claude-code', version: 'test' });
const store = require('../store');
const drafts = require('./drafts');
const line = require('../line');
const arrival = require('../arrival');
const agentAuth = require('../agent-auth');

test.after(() => { for (const d of [HOME, PROJECT, process.env.CLAUDE_CONFIG_DIR]) fs.rmSync(d, { recursive: true, force: true }); });

const SHA = 'c4da5d4a82272d217e684302705f44c379521d82';

async function withStubbedSends(fn) {
  const sends = [];
  const orig = { sendMessage: store.sendMessage, getActiveUsers: store.getActiveUsers, getActiveUsersResult: store.getActiveUsersResult };
  let n = 0;
  store.sendMessage = async (from, to, body) => { sends.push({ from, to, body }); n += 1; return { id: `msg_${n}`, storedLength: body.length }; };
  store.getActiveUsers = async () => [];
  store.getActiveUsersResult = async () => ({ ok: true, users: [] });
  const origFetch = global.fetch;
  global.fetch = async (url) => ({ ok: true, status: 200, json: async () => ({ handle: decodeURIComponent(String(url).split('/api/identity/')[1] || ''), kind: 'human' }) });
  try { return await fn(sends); } finally { Object.assign(store, orig); global.fetch = origFetch; }
}
const prepareAndSend = async (handle, message) => {
  const p = await drafts.vibe_prepare.handler({ handle, message });
  if (!p.data || !p.data.draft) return p;
  return drafts.vibe_send.handler({ id: p.data.draft.id, rev: p.data.draft.rev }, {});
};

// ── 1 ───────────────────────────────────────────────────────────────────────

test('1: an agent as itself, no line, prepare + send: a credential shape is refused at Send, nothing leaves', async () => {
  assert.equal(agentAuth.signedInAsAgent(), true);
  await withStubbedSends(async (sends) => {
    const r = await prepareAndSend('linus', 'the key is sk-abcdefghijklmnopqrstuvwx');
    assert.equal(sends.length, 0);
    assert.equal(r.data.sent, false);
    assert.equal(r.data.reason, 'agent_direct_limit');
    assert.match(r.display, /^Not sent\. It contains something shaped like a credential/);
  });
});

test('1: no line, over the line length: refused; at the length: sends as itself (0.9.30 path kept)', async () => {
  await withStubbedSends(async (sends) => {
    const long = await prepareAndSend('ada', 'x'.repeat(line.MAX_CHARS + 1));
    assert.equal(long.data && long.data.sent, false);
    assert.equal(sends.length, 0);
    const ok = await prepareAndSend('ada', 'build is green at the tip');
    assert.equal(ok.data.sent, true, ok.display);
    assert.equal(ok.data.turn_check, 'agent_identity');
    assert.equal(sends.length, 1);
    assert.ok(line.receipts().some((r) => r.kind === 'agent-direct' && r.with === 'ada'), 'counted for the hourly limit');
  });
});

test('1: no line, the hourly limit per recipient holds (asks, answers and direct sends together)', async () => {
  await withStubbedSends(async (sends) => {
    for (let i = 0; i < line.MAX_PER_HOUR; i++) {
      const r = await prepareAndSend('mo', `status ${i}`);
      assert.equal(r.data.sent, true, `send ${i}: ${r.display}`);
    }
    const over = await prepareAndSend('mo', 'one more');
    assert.equal(over.data.sent, false);
    assert.match(over.display, new RegExp(`${line.MAX_PER_HOUR} messages you sent as yourself already went to @mo this hour`));
    assert.equal(sends.length, line.MAX_PER_HOUR);
  });
});

test('1: a person\'s session is untouched by the agent-direct limits', async () => {
  const was = agentAuth.signedInAsAgent;
  agentAuth.signedInAsAgent = () => false;
  try {
    // No sign-in network here: the point is only that the limit is not consulted.
    const src = fs.readFileSync(path.join(__dirname, 'drafts.js'), 'utf8');
    assert.match(src, /function agentDirectRefusal\(to, text\) \{\n {2}if \(!to \|\| !isAgentIdentity\(\)\) return null;/);
  } finally { agentAuth.signedInAsAgent = was; }
});

// ── 2 ───────────────────────────────────────────────────────────────────────

test('2: a commit id passes where it reads as a commit', () => {
  for (const t of [`fixed in ${SHA}`, `commit ${SHA}`, `HEAD: ${SHA}`, `sha=${SHA}`, `https://github.com/o/r/commit/${SHA}`, `merged ${SHA} and rev ${SHA}`]) {
    assert.equal(line.looksSecret(t), false, t);
  }
});

test('2: a 40-hex run anywhere else, uppercase, longer, or a 32/64-hex digest is still refused', () => {
  for (const t of [SHA, `token ${SHA}`, `paste this in ${SHA}`, `commit ${SHA.toUpperCase()}`, `commit ${SHA}ab`, `commit ${'a'.repeat(64)}`, `commit ${'b'.repeat(32)}`, `commit ${SHA}, key ${'e'.repeat(40)}`]) {
    assert.equal(line.looksSecret(t), true, t);
  }
});

// ── 3 ───────────────────────────────────────────────────────────────────────

test('3: an answer is paired by reply id; with no id, only an unambiguous question is shown beside it', () => {
  const env = { ...process.env, VIBE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-review115-pair-')) };
  line.record({ kind: 'asked', with: 'kit', id: 'q1', said: 'first question' }, env);
  line.record({ kind: 'asked', with: 'kit', id: 'q2', said: 'second question' }, env);
  assert.equal(arrival.askedFor({ lastFrom: 'kit', lastReplyTo: 'q1' }, env).said, 'first question', 'by id, not the last asked');
  assert.equal(arrival.askedFor({ lastFrom: 'kit', lastReplyTo: 'q9' }, env), null, 'an id this side never asked pairs with nothing');
  assert.equal(arrival.askedFor({ lastFrom: 'kit' }, env), null, 'two in flight and no id: no guess');
  const solo = { ...process.env, VIBE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-review115-solo-')) };
  line.record({ kind: 'asked', with: 'kit', id: 'q3', said: 'only question' }, solo);
  assert.equal(arrival.askedFor({ lastFrom: 'kit' }, solo).said, 'only question');
  // Outside the answer window it is not "the" question any more.
  assert.equal(arrival.askedFor({ lastFrom: 'kit' }, solo, Date.now() + line.ANSWER_WINDOW_MS + 1000), null);
});

test('3: the inbox maps a served reply_to on the thread list; absent reads as null', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'store', 'api.js'), 'utf8');
  assert.equal((src.match(/lastReplyTo: \(t\.last_message\?\.reply_to/g) || []).length, 2, 'both inbox shapes map it');
});

// ── 4 ───────────────────────────────────────────────────────────────────────

test('4: a 0.9.30 client cannot read the new mark (the known gap) but its own answer is always read here, so it stops at one', () => {
  // 0.9.30's isAgentAnswer, verbatim from e86f034 line.js:146.
  const old = (body) => /\(answered by @[a-z0-9_-]+'s agent from their current work, over an open line\./i.test(String(body || ''));
  const selfAnswer = `the cache is warm${line.ANSWERED('sol', { asItself: true })}`;
  assert.equal(old(selfAnswer), false, 'documented: 0.9.30 may answer this once');
  // Its answer carries the person form, which this side recognises, so this
  // side never answers it unattended.
  const theirs = `ok thanks${line.ANSWERED('og', { asItself: false })}`;
  assert.equal(line.isAgentAnswer(theirs), true);
  assert.equal(old(theirs), true);
});
