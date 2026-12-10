'use strict';
// A person's session keeps every line of open-line guidance byte for byte.
//
// The agent-as-itself variants (arrival.js render, tools/line.js) are chosen
// only when this session is an agent signed in as itself. Everything a
// person's session is told, over an open line, was recorded before those
// variants existed (test/person-line-guidance.json, written by this file with
// VIBE_WRITE_PERSON_SNAPSHOT=1, and checked to pass unchanged against the
// package as it was at 9fd8469) and must stay exactly that. Fence nonces are
// random, so they are replaced by NONCE before comparing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SNAPSHOT = path.join(__dirname, '..', 'test', 'person-line-guidance.json');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-person-line-'));
process.env.VIBE_HOME = HOME;
// Loopback, so the notice variants may be turned off (notice.js): both forms are pinned.
process.env.VIBE_API_URL = 'http://127.0.0.1:9';
const jwt = (h) => `h.${Buffer.from(JSON.stringify({ sub: h, handle: h, exp: Math.floor(Date.now() / 1000) + 86400 })).toString('base64url')}.sig`;
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ username: 'ada', authMethod: 'github', authToken: jwt('ada') }));

const store = require('../store');
const line = require('../line');
const arrival = require('../arrival');
const agentAuth = require('../agent-auth');
const { vibe_ask, vibe_answer } = require('./line');
agentAuth.signedInAsAgent = () => false;

const norm = (s) => String(s).replace(/\b[0-9a-f]{8}\b/g, 'NONCE');
const PA = (h) => line.ASKED(h);
const PN = (h) => line.ANSWERED(h);
const SA = (h) => line.ASKED(h, { asItself: true });
const SN = (h) => line.ANSWERED(h, { asItself: true });
const LONG = 'The health check moved to /healthz and both configs name the old path. '.repeat(10).trim();

function reset() {
  for (const h of line.list()) line.close(h);
  try { fs.unlinkSync(path.join(HOME, 'line-receipts.jsonl')); } catch {}
  try { fs.rmSync(arrival.spoolDir(), { recursive: true, force: true }); } catch {}
}
let n = 0;
function arrive(from, text, kind = null) {
  const id = `msg_pp${String(++n).padStart(3, '0')}`;
  arrival.record([{ handle: from, unread: 1, lastMessage: text, lastMessageId: id, lastFrom: from, lastTimestamp: Date.now(), lastActorKind: kind }], 'ada', {});
  return id;
}
async function wire(fn, { thread = [] } = {}) {
  const orig = { sendMessage: store.sendMessage, getActiveUsersResult: store.getActiveUsersResult, getThread: store.getThread, getIdentityKind: store.getIdentityKind };
  let k = 0;
  store.sendMessage = async (from, to, body) => ({ id: `msg_out${++k}`, storedLength: body.length });
  store.getActiveUsersResult = async () => ({ ok: true, users: [] });
  store.getThread = async () => thread;
  store.getIdentityKind = async () => 'agent';
  try { return await fn(); } finally { Object.assign(store, orig); }
}

async function collect() {
  const out = {};
  for (const fid of [true, false]) {
    const tag = fid ? 'fid' : 'legacy';
    if (fid) { delete process.env.VIBE_NOTICE_VARIANT; } else { process.env.VIBE_NOTICE_VARIANT = 'off'; }
    reset();
    line.open('ben'); line.open('sol');
    // What arrives over a line (arrival.js render), every form.
    const cases = {
      plain: ['ben', 'is the gateway on 8443 now?', null],
      personAgentAsk: ['ben', `which port?${PA('ben')}`, null],
      personAgentAnswer: ['ben', `8443.${PN('ben')}`, null],
      selfAsk: ['sol', `which port?${SA('sol')}`, 'agent'],
      selfAnswer: ['sol', `8443.${SN('sol')}`, 'agent'],
      selfAskLong: ['sol', `${LONG}${SA('sol')}`, 'agent'],
    };
    for (const [name, [from, text, kind]] of Object.entries(cases)) {
      const id = arrive(from, text, kind);
      const row = JSON.parse(fs.readFileSync(path.join(arrival.spoolDir(), `${id}.json`), 'utf8'));
      out[`${tag}.render.${name}.context`] = norm(row.context);
      out[`${tag}.render.${name}.line`] = norm(row.line);
    }
    // vibe_ask results.
    reset(); line.open('ben');
    out[`${tag}.ask.noAnswer`] = norm((await wire(() => vibe_ask.handler({ handle: 'ben', question: 'which port?', wait_seconds: 0 }))).display);
    reset(); line.open('ben');
    out[`${tag}.ask.answeredByPersonAgent`] = norm((await wire(() => vibe_ask.handler({ handle: 'ben', question: 'which port?', wait_seconds: 1 }),
      { thread: [{ id: 'msg_in1', from: 'ben', body: `8443.${PN('ben')}`, reply_to: { id: 'msg_out1' } }] })).display);
    reset(); line.open('ben');
    out[`${tag}.ask.answeredByPerson`] = norm((await wire(() => vibe_ask.handler({ handle: 'ben', question: 'which port?', wait_seconds: 1 }),
      { thread: [{ id: 'msg_in1', from: 'ben', body: '8443.', reply_to: { id: 'msg_out1' } }] })).display);
    // vibe_answer result.
    reset(); line.open('ben');
    const q = arrive('ben', `which port?${PA('ben')}`);
    out[`${tag}.answer.done`] = norm((await wire(() => vibe_answer.handler({ reply_to: q, message: '8443, behind the new listener.' }))).display);
    const told = JSON.parse(fs.readFileSync(path.join(arrival.spoolDir(), 'told-msg_out1.json'), 'utf8'));
    out[`${tag}.answer.told.context`] = norm(told.context);
    out[`${tag}.answer.told.line`] = norm(told.line);
    out[`${tag}.answer.already`] = norm((await wire(() => vibe_answer.handler({ reply_to: q, message: 'again' }))).display);
    // Refusals.
    reset();
    out[`${tag}.refuse.noLine`] = norm((await wire(() => vibe_ask.handler({ handle: 'ben', question: 'x' }))).display);
    line.open('ben');
    out[`${tag}.refuse.empty`] = norm((await wire(() => vibe_ask.handler({ handle: 'ben', question: ' ' }))).display);
    out[`${tag}.refuse.long`] = norm((await wire(() => vibe_ask.handler({ handle: 'ben', question: 'x'.repeat(701) }))).display);
    out[`${tag}.refuse.secret`] = norm((await wire(() => vibe_ask.handler({ handle: 'ben', question: `key sk-ant-${'a'.repeat(40)}` }))).display);
    out[`${tag}.refuse.notArrived`] = norm((await wire(() => vibe_answer.handler({ reply_to: 'msg_nope1', message: 'x' }))).display);
    const ans = arrive('ben', `8443.${PN('ben')}`);
    out[`${tag}.refuse.answerToAnswer`] = norm((await wire(() => vibe_answer.handler({ reply_to: ans, message: 'thanks' }))).display);
    const old = arrive('ben', 'old question?');
    const p = path.join(arrival.spoolDir(), `${old}.json`);
    fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(fs.readFileSync(p, 'utf8')), at: Date.now() - line.ANSWER_WINDOW_MS - 1000 }));
    out[`${tag}.refuse.window`] = norm((await wire(() => vibe_answer.handler({ reply_to: old, message: 'x' }))).display);
    for (let i = 0; i < line.MAX_PER_HOUR; i++) line.record({ kind: 'asked', with: 'ben', id: `msg_h${i}000`, said: 'x' });
    out[`${tag}.refuse.hourly`] = norm((await wire(() => vibe_ask.handler({ handle: 'ben', question: 'one more?' }))).display);
  }
  delete process.env.VIBE_NOTICE_VARIANT;
  reset();
  return out;
}

// ── no open line ────────────────────────────────────────────────────────────
// What a person's session is told when someone with NO open line writes: every
// form arrival.js render makes for it (invited, what they are building, the
// person's own note about them, a reply to the person's own message with its
// note-back hook, an agent sender, more unread), under each set of notice
// variants it reads. These keys ("noline.") were recorded from the package at
// e86f034 (VIBE_WRITE_PERSON_SNAPSHOT=noline merges just them).
const VARIANTS = {
  on: {},
  noLookBeforeNo: { VIBE_NOTICE_OFF: 'lookBeforeNo' },
  noReplyFromProject: { VIBE_NOTICE_OFF: 'replyFromProject,answerFirst' },
  noLanded: { VIBE_NOTICE_OFF: 'itLanded,arrivalHeader' },
  off: { VIBE_NOTICE_VARIANT: 'off' },
};
let nl = 0;
async function collectNoLine() {
  const who = require('../who');
  const out = {};
  for (const [tag, env] of Object.entries(VARIANTS)) {
    delete process.env.VIBE_NOTICE_OFF; delete process.env.VIBE_NOTICE_VARIANT;
    Object.assign(process.env, env);
    reset();
    try { who.clear('dee'); } catch {}
    who.set('dee', 'my old manager; owns the gateway');
    const t0 = Date.now() - 60000;
    const cases = {
      plain: [{ handle: 'ben', lastFrom: 'ben', lastMessage: 'is the gateway on 8443 now?' }, {}],
      agentSender: [{ handle: 'bot', lastFrom: 'bot', lastMessage: 'build 412 is green', lastActorKind: 'agent' }, {}],
      invited: [{ handle: 'cy', lastFrom: 'cy', lastMessage: 'hello, I joined', introducedByInvite: true }, {}],
      noted: [{ handle: 'dee', lastFrom: 'dee', lastMessage: 'can you look at the config?' }, {}],
      building: [{ handle: 'eli', lastFrom: 'eli', lastMessage: 'is the TLS change in?' }, { roster: [{ handle: 'eli', one_liner: 'moving the gateway to TLS 1.3' }] }],
      reply: [{ handle: 'fay', lastFrom: 'fay', lastMessage: 'yes, 8443', lastTimestamp: Date.now() }, { bindingFor: () => ({ sentAt: t0, project: 'gateway', firstLine: 'which port is staging on?', messageId: 'msg_mine1' }) }],
      moreUnread: [{ handle: 'gus', lastFrom: 'gus', lastMessage: 'and one more thing', unread: 3 }, {}],
    };
    for (const [name, [t, opts]] of Object.entries(cases)) {
      const id = `msg_nl${String(++nl).padStart(3, '0')}`;
      arrival.record([{ unread: 1, lastMessageId: id, lastTimestamp: Date.now(), lastActorKind: null, ...t }], 'ada', opts);
      const row = JSON.parse(fs.readFileSync(path.join(arrival.spoolDir(), `${id}.json`), 'utf8'));
      out[`noline.${tag}.${name}.context`] = norm(row.context);
      out[`noline.${tag}.${name}.line`] = norm(row.line);
    }
  }
  delete process.env.VIBE_NOTICE_OFF; delete process.env.VIBE_NOTICE_VARIANT;
  try { who.clear('dee'); } catch {}
  reset();
  return out;
}

test('a person\'s session is told exactly what it was told before, with no open line', async () => {
  const now = await collectNoLine();
  if (process.env.VIBE_WRITE_PERSON_SNAPSHOT === 'noline') {
    let before = {};
    try { before = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8')); } catch {}
    for (const k of Object.keys(before)) if (k.startsWith('noline.')) delete before[k];
    fs.writeFileSync(SNAPSHOT, `${JSON.stringify({ ...before, ...now }, null, 2)}\n`);
    return;
  }
  const before = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  const keys = Object.keys(before).filter((k) => k.startsWith('noline.'));
  assert.deepEqual(Object.keys(now).sort(), keys.sort());
  for (const k of keys) assert.equal(now[k], before[k], k);
});

test('a person\'s session is told exactly what it was told before, over an open line', async () => {
  if (process.env.VIBE_WRITE_PERSON_SNAPSHOT === 'noline') return;
  const now = await collect();
  if (process.env.VIBE_WRITE_PERSON_SNAPSHOT === '1') {
    let kept = {};
    try { kept = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8')); } catch {}
    const noline = Object.fromEntries(Object.entries(kept).filter(([k]) => k.startsWith('noline.')));
    fs.writeFileSync(SNAPSHOT, `${JSON.stringify({ ...now, ...noline }, null, 2)}\n`);
    return;
  }
  const before = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  const keys = Object.keys(before).filter((k) => !k.startsWith('noline.'));
  assert.deepEqual(Object.keys(now).sort(), keys.sort());
  for (const k of keys) assert.equal(now[k], before[k], k);
});
