/**
 * The operator's side of an agent pair (#115 gap 4).
 *
 * Two agents signed in as themselves, run by one person, work a task over an
 * open line. That person — the operator — needs two things the line alone
 * does not give:
 *
 *   1. A DIGEST at their next pause of what the pair asked and answered. The
 *      line receipts already hold it (line.js record); this reads them.
 *   2. A way to DECIDE. An agent asks for a decision (vibe_decision, agent
 *      only); the request waits on the agent's machine and is shown in the
 *      operator's digest; the operator answers with a GO typed in a terminal.
 *
 * #115's open question was: threads are one-to-one, so how does the second
 * agent read a go given to the first? Answer: a go is TWO INDEPENDENT DMs, one
 * to each agent, from the operator, with the same words and a trailer that
 * names the decision, both recipients, a digest of the words, and an expiry.
 * Each agent reads its own copy in its own thread, and the digest proves to
 * each that the other was told the same thing. Nothing is relayed by an
 * agent, and nothing new is added to the platform.
 *
 * The rules, in code, not in a prompt:
 *   - Bounded. A request is at most REQUEST_MAX chars and up to OPTIONS_MAX
 *     short options; at most OPEN_MAX open per agent; it expires after
 *     REQUEST_TTL_MS. A go is at most GO_MAX chars, only for an OPEN request,
 *     once per request (idempotency key per request and recipient), and holds
 *     for GO_TTL_MS. Credential shapes are refused both ways (line.js).
 *   - Attributable. The go names who gave it, for which request, to whom; a
 *     receiving agent treats it as a go only when the sender is the operator
 *     the service serves for it, the words match the digest, it is addressed
 *     to it, and it has not expired. Anything else reads as an ordinary message.
 *   - No automatic action. Nothing here runs anything. A request is a local
 *     file. The digest is a note shown at a pause. The go is sent only by the
 *     operator's own command after they see the exact text and both
 *     recipients; the receiving agent is told it is information that
 *     authorizes only what it says.
 *   - Read-only across identities. The operator's side READS the agents'
 *     line-receipts.jsonl and decisions.jsonl from the directories they named
 *     with `pair watch`; it never writes there, and never reads a credential.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { vibeHome } = require('./vibe-home');
const line = require('./line');

const REQUEST_MAX = 400;
const OPTIONS_MAX = 4;
const OPTION_MAX = 80;
const OPEN_MAX = 3;
const REQUEST_TTL_MS = 2 * 60 * 60 * 1000;
const GO_MAX = 400;
const GO_TTL_MS = 2 * 60 * 60 * 1000;
const DIGEST_EVERY_MS = 10 * 60 * 1000;   // at most one digest per this, and only when something is new
const DIGEST_ITEMS = 8;                    // exchanges named in one digest; the rest are counted

const norm = line.norm;
const decisionsFile = (env) => path.join(vibeHome(env), 'decisions.jsonl');
const watchFile = (env) => path.join(vibeHome(env), 'pair-watch.json');
const digestStateFile = (env) => path.join(vibeHome(env), 'pair-digest-state.json');
const givenFile = (env) => path.join(vibeHome(env), 'decisions-given.jsonl');
const plansDir = (env) => path.join(vibeHome(env), 'decisions-given');
const planFile = (env, id) => path.join(plansDir(env), `${id}.json`);
const ID = /^d-[0-9a-f]{8}$/;

function readJsonl(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return raw.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && typeof r === 'object');
}
function appendJsonl(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 });
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function readJson(file, fallback) {
  try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return v && typeof v === 'object' ? v : fallback; } catch { return fallback; }
}
const sha = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
const clip = (t, n) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

// ── the agent's side: a decision request (local only) ───────────────────────

/** Requests in one identity directory, each with its state at `now`. */
function requests(env = process.env, now = Date.now()) {
  const rows = readJsonl(decisionsFile(env));
  const byId = new Map();
  for (const r of rows) {
    if (r.kind === 'request' && ID.test(r.id) && !byId.has(r.id)) byId.set(r.id, { ...r, state: 'open' });
    else if (r.kind === 'closed' && byId.has(r.id)) byId.get(r.id).state = r.how === 'go' ? 'decided' : 'withdrawn';
  }
  for (const r of byId.values()) if (r.state === 'open' && !(now < r.expiresAt)) r.state = 'expired';
  return [...byId.values()];
}

/**
 * Record a request for a decision. Returns { ok, request } or { ok:false, why }.
 * Writes one line to this identity's decisions.jsonl and nothing else.
 */
function request({ from, question, options = [], project = null }, env = process.env, now = Date.now()) {
  const q = String(question || '').trim();
  const opts = (Array.isArray(options) ? options : []).map((o) => String(o || '').trim()).filter(Boolean);
  if (!q) return { ok: false, why: 'The question is empty.' };
  if (q.length > REQUEST_MAX) return { ok: false, why: `A decision request is at most ${REQUEST_MAX} characters; this is ${q.length}. Ask one specific thing.` };
  if (opts.length > OPTIONS_MAX) return { ok: false, why: `At most ${OPTIONS_MAX} options.` };
  if (opts.some((o) => o.length > OPTION_MAX)) return { ok: false, why: `Each option is at most ${OPTION_MAX} characters.` };
  if ([q, ...opts].some((t) => line.looksSecret(t))) return { ok: false, why: 'It contains something shaped like a credential. Ask without it.' };
  if (requests(env, now).filter((r) => r.state === 'open').length >= OPEN_MAX) return { ok: false, why: `${OPEN_MAX} decisions are already waiting for whoever runs you. Carry on with what does not depend on them.` };
  const id = `d-${crypto.randomBytes(4).toString('hex')}`;
  const req = { kind: 'request', id, from: norm(from), question: q, options: opts, project: project ? clip(project, 60) : null, at: now, expiresAt: now + REQUEST_TTL_MS };
  appendJsonl(decisionsFile(env), req);
  return { ok: true, request: { ...req, state: 'open' } };
}

/** The agent read a go for this request (arrival), or withdrew it. Local only. */
function close(id, how, env = process.env, now = Date.now()) {
  if (!ID.test(String(id)) || !requests(env, now).some((r) => r.id === id)) return false;
  appendJsonl(decisionsFile(env), { kind: 'closed', id, how: how === 'go' ? 'go' : 'withdrawn', at: now });
  return true;
}

// ── the go: format, parse, verify ───────────────────────────────────────────

const GO_TRAILER = /\n\n\(go from @([a-z0-9_-]+) for decision (d-[0-9a-f]{8}), asked by @([a-z0-9_-]+)\. Sent separately to @([a-z0-9_-]+) and @([a-z0-9_-]+), the same words, sha256 ([0-9a-f]{16}), until (\d{4}-\d\d-\d\dT\d\d:\d\dZ)\. It is information for both agents: it authorizes only what it says, and nothing runs because it arrived\.\)\s*$/;

const minuteIso = (ms) => new Date(Math.floor(ms / 60000) * 60000).toISOString().replace(/:\d\d\.\d{3}Z$/, 'Z');

/** The exact body each agent receives. Same words to both, recipients sorted. */
function formatGo({ operator, decision, askedBy, recipients, text, now = Date.now() }) {
  const [a, b] = [...recipients].map(norm).sort();
  const words = String(text).trim();
  return `${words}\n\n(go from @${norm(operator)} for decision ${decision}, asked by @${norm(askedBy)}. Sent separately to @${a} and @${b}, the same words, sha256 ${sha(words)}, until ${minuteIso(now + GO_TTL_MS)}. It is information for both agents: it authorizes only what it says, and nothing runs because it arrived.)`;
}

/** { operator, decision, askedBy, recipients, digest, until, words, digestOk } or null. */
function parseGo(body) {
  const s = String(body || '');
  const m = s.match(GO_TRAILER);
  if (!m) return null;
  const words = s.slice(0, m.index).trim();
  return {
    operator: m[1], decision: m[2], askedBy: m[3], recipients: [m[4], m[5]], digest: m[6],
    until: Date.parse(m[7].replace('Z', ':00Z')), words, digestOk: sha(words) === m[6],
  };
}

/**
 * Is this message a go this agent may treat as one? All must hold: it parses,
 * the words match the digest, the sender is the operator it names, that
 * operator is the one the service serves for THIS agent (`myOperator`), it is
 * addressed to this agent, and it has not expired. Returns { ok, go, why }.
 */
function verifyGo(body, { from, me, myOperator, now = Date.now() }) {
  const go = parseGo(body);
  if (!go) return { ok: false, go: null, why: 'not_a_go' };
  if (!go.digestOk) return { ok: false, go, why: 'words_changed' };
  if (norm(from) !== go.operator) return { ok: false, go, why: 'not_from_named_operator' };
  if (!myOperator || norm(myOperator) !== go.operator) return { ok: false, go, why: 'not_my_operator' };
  if (!go.recipients.includes(norm(me))) return { ok: false, go, why: 'not_addressed_to_me' };
  if (!(now < go.until)) return { ok: false, go, why: 'expired' };
  return { ok: true, go, why: null };
}

// ── the operator's side ─────────────────────────────────────────────────────

/** The agent identity directories this operator watches: [{ dir, handle }]. */
function watched(env = process.env) {
  const v = readJson(watchFile(env), {});
  return Array.isArray(v.agents) ? v.agents.filter((a) => a && typeof a.dir === 'string' && line.validHandle(norm(a.handle))) : [];
}

/** The handle an identity directory is signed in as, from its config (never its credential). */
function handleOf(dir) {
  const cfg = readJson(path.join(dir, 'config.json'), {});
  const h = norm(cfg.username || cfg.handle);
  return line.validHandle(h) ? h : null;
}

/** `pair watch <dir> <dir>`: exactly two agent identity directories. */
function watch(dirs, env = process.env) {
  if (!Array.isArray(dirs) || dirs.length !== 2) throw new Error('Name the two agents\' identity directories (their VIBE_HOME): npx slashvibe-mcp pair watch <dir> <dir>');
  const mine = (() => { try { return fs.realpathSync(vibeHome(env)); } catch { return path.resolve(vibeHome(env)); } })();
  const agents = dirs.map((d) => {
    let real;
    try { real = fs.realpathSync(path.resolve(String(d))); } catch { throw new Error(`${d}: no such directory.`); }
    if (!fs.statSync(real).isDirectory()) throw new Error(`${d}: not a directory.`);
    if (real === mine) throw new Error(`${d} is your own identity directory, not an agent's.`);
    const handle = handleOf(real);
    if (!handle) throw new Error(`${d}: no signed-in identity there (no config.json with a handle). Start that agent once first.`);
    return { dir: real, handle };
  });
  if (agents[0].dir === agents[1].dir || agents[0].handle === agents[1].handle) throw new Error('Two different agents, please.');
  writeJson(watchFile(env), { agents, since: Date.now() });
  return agents;
}
function unwatch(env = process.env) {
  try { fs.unlinkSync(watchFile(env)); return true; } catch { return false; }
}

/** Everything the digest says, as data. Read-only on the agents' directories. */
function collect(env = process.env, { since = 0, now = Date.now() } = {}) {
  const agents = watched(env);
  const exchanges = [];
  const open = [];
  for (const a of agents) {
    const aenv = { ...env, VIBE_HOME: a.dir };
    for (const r of line.receipts({ env: aenv, sinceMs: Infinity, now })) {
      if (!(r.at > since)) continue;
      if (r.kind === 'asked' || r.kind === 'answered') exchanges.push({ by: a.handle, kind: r.kind, with: r.with, said: r.said || '', at: r.at });
    }
    for (const q of requests(aenv, now)) if (q.state === 'open') open.push({ ...q, by: a.handle });
  }
  exchanges.sort((x, y) => x.at - y.at);
  open.sort((x, y) => x.at - y.at);
  return { agents, exchanges, open };
}

/** The digest text, for a terminal or for the operator's next pause. */
function digestText(data, { now = Date.now() } = {}) {
  const { agents, exchanges, open } = data;
  if (agents.length === 0) return 'No agent pair is watched here. npx slashvibe-mcp pair watch <dir> <dir>';
  const names = agents.map((a) => `@${a.handle}`).join(' and ');
  const out = [];
  const asks = exchanges.filter((e) => e.kind === 'asked').length;
  const answers = exchanges.filter((e) => e.kind === 'answered').length;
  out.push(`/vibe · ${names}: ${asks} asked, ${answers} answered${open.length ? `, ${open.length} decision${open.length === 1 ? '' : 's'} waiting for you` : ''}.`);
  for (const e of exchanges.slice(-DIGEST_ITEMS)) out.push(`  @${e.by} ${e.kind === 'asked' ? 'asked' : 'answered'} @${e.with}: "${clip(e.said, 120)}"`);
  if (exchanges.length > DIGEST_ITEMS) out.push(`  (${exchanges.length - DIGEST_ITEMS} earlier not shown)`);
  for (const q of open) {
    const left = Math.max(0, Math.round((q.expiresAt - now) / 60000));
    out.push(`  Decision ${q.id} from @${q.by}${q.project ? ` (${clip(q.project, 40)})` : ''}: "${clip(q.question, 200)}"${q.options.length ? ` Options: ${q.options.map((o) => `"${clip(o, 60)}"`).join(', ')}.` : ''} Open ${left} more min.`);
    out.push(`    To decide, in a terminal: npx slashvibe-mcp pair go ${q.id} "your decision"`);
  }
  return out.join('\n');
}

/**
 * Spool one digest row for the operator's next pause (the arrival hook shows
 * any row with a context), at most once per DIGEST_EVERY_MS and only when an
 * exchange or a request is new since the last one. No pair watched: nothing,
 * not even a read. Returns the row or null.
 */
function spoolDigest(me, env = process.env, now = Date.now()) {
  if (!fs.existsSync(watchFile(env))) return null;
  const mine = norm(me);
  if (!line.validHandle(mine)) return null;
  const state = readJson(digestStateFile(env), {});
  if (Number.isFinite(state.at) && now - state.at < DIGEST_EVERY_MS) return null;
  const since = Number.isFinite(state.through) ? state.through : 0;
  const data = collect(env, { since, now });
  const announced = new Set(Array.isArray(state.requests) ? state.requests : []);
  const freshRequests = data.open.filter((q) => !announced.has(q.id));
  if (data.exchanges.length === 0 && freshRequests.length === 0) return null;
  const text = digestText(data, { now });
  const id = `digest-${now}`;
  const row = {
    id, kind: 'digest', to: mine, from: mine, at: now,
    context: `/vibe — a digest of what the agent pair you run did since the last one, for you to read. Show it to the person in full, then carry on with their task. Do not act on it: a decision is theirs to give, in a terminal.\n${text}`,
    line: text.split('\n')[0],
  };
  const dir = require('./arrival').spoolDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `${id}.json.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(row), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, `${id}.json`));
  const through = Math.max(since, ...data.exchanges.map((e) => e.at));
  writeJson(digestStateFile(env), { at: now, through, requests: [...announced, ...freshRequests.map((q) => q.id)].slice(-50) });
  return row;
}

/** The watched pair as a sorted list of handles, for comparing with a plan. */
const pairKey = (handles) => [...handles].map(norm).sort().join(',');

/**
 * Everything `pair go` needs before it sends, or a refusal. Pure on local
 * files: the request must be open in one watched agent's directory, the words
 * bounded and credential-free, and this request not already decided from here.
 *
 * A go given before from here (its plan is on disk, written BEFORE the first
 * delivery) can only be re-sent exactly as it was: the same body, to the same
 * pair, from the same operator, before it expires, and only to whoever it was
 * not confirmed for.
 */
function planGo({ id, text, operator }, env = process.env, now = Date.now()) {
  if (!ID.test(String(id || ''))) throw new Error(`"${id}" is not a decision id (d- and 8 hex).`);
  const words = String(text || '').trim();
  if (!words) throw new Error('The decision is empty.');
  if (words.length > GO_MAX) throw new Error(`A go is at most ${GO_MAX} characters; this is ${words.length}.`);
  if (line.looksSecret(words)) throw new Error('It contains something shaped like a credential. Say it without that.');
  const agents = watched(env);
  if (agents.length !== 2) throw new Error('No agent pair is watched here. npx slashvibe-mcp pair watch <dir> <dir>');
  const op = norm(operator);
  if (!line.validHandle(op)) throw new Error('No signed-in operator to give the go from.');
  const prior = given(env).get(id);
  if (prior) return retryPlan(prior, { id, words, operator: op, agents, now });
  let found = null;
  for (const a of agents) {
    const q = requests({ ...env, VIBE_HOME: a.dir }, now).find((r) => r.id === id);
    if (q) found = { ...q, by: a.handle };
  }
  if (!found) throw new Error(`No decision ${id} from @${agents[0].handle} or @${agents[1].handle}.`);
  if (found.state !== 'open') throw new Error(`Decision ${id} is ${found.state}; nothing to decide.`);
  const recipients = agents.map((a) => a.handle);
  const body = formatGo({ operator: op, decision: id, askedBy: found.by, recipients, text: words, now });
  return {
    decision: id, operator: op, request: found, recipients, allRecipients: recipients, body,
    digest: sha(words), until: parseGo(body).until, retry: false,
  };
}

/** A re-send of a go already planned from here, or a refusal. */
function retryPlan(prior, { id, words, operator, agents, now }) {
  const unsent = prior.to.filter((h) => !prior.sent[h]);
  if (unsent.length === 0) throw new Error(`Decision ${id} was already decided from here, and reached both.`);
  const was = parseGo(prior.body);
  if (!was || was.decision !== id) throw new Error(`The record of decision ${id} here is damaged; nothing will be sent for it.`);
  if (was.words !== words) throw new Error(`Decision ${id} was already given in other words; it can only be re-sent as it was.`);
  if (was.operator !== operator) throw new Error(`Decision ${id} was given from @${was.operator}, not @${operator}; only @${was.operator} can re-send it.`);
  if (pairKey(agents.map((a) => a.handle)) !== pairKey(prior.to)) {
    throw new Error(`Decision ${id} was given to @${prior.to.join(' and @')}, but the pair watched here has changed. It is not re-sent to a different pair.`);
  }
  if (!(now < was.until)) throw new Error(`Decision ${id} was given, and its time has passed before it reached @${unsent.join(' and @')}. Ask for the decision again.`);
  return {
    decision: id, operator, request: { id, by: prior.askedBy, question: prior.question || '' },
    recipients: unsent, allRecipients: prior.to, body: prior.body, digest: prior.digest, until: was.until, retry: true,
  };
}

function readPlan(env, id) {
  const p = readJson(planFile(env, id), null);
  if (!p || p.decision !== id || typeof p.body !== 'string' || !Array.isArray(p.to)) return null;
  return p;
}

/**
 * What was given from here, per decision: { to, sent, body, digest, askedBy,
 * question, operator, until }. The plan is one immutable file per decision
 * (decisions-given/<id>.json, created exclusively); deliveries are appended to
 * decisions-given.jsonl as each one is confirmed.
 */
function given(env = process.env) {
  const out = new Map();
  let files = [];
  try { files = fs.readdirSync(plansDir(env)); } catch { /* none yet */ }
  for (const f of files) {
    const m = f.match(/^(d-[0-9a-f]{8})\.json$/);
    if (!m) continue;
    const p = readPlan(env, m[1]);
    if (p) out.set(p.decision, { ...p, sent: {} });
  }
  for (const g of readJsonl(givenFile(env))) {
    const cur = out.get(g.decision);
    // A delivery row counts only for a planned decision and one of its recipients.
    if (!cur || typeof g.to !== 'string' || !cur.to.includes(g.to) || !g.sent) continue;
    cur.sent[g.to] = g.sent;
  }
  return out;
}

/**
 * Persist the plan before anything is delivered, or confirm the one already
 * persisted is this exact go. Re-checks everything that can change while the
 * operator reads the preview: expiry, the watched pair, the operator, the
 * request still being open, and that no other go was planned for this id in
 * the meantime. Returns the recipients still to deliver to.
 */
function commitGo(plan, env, now) {
  const id = plan.decision;
  if (!ID.test(String(id || '')) || typeof plan.body !== 'string') throw new Error('Not a planned go.');
  const go = parseGo(plan.body);
  if (!go || go.decision !== id || !go.digestOk) throw new Error(`The go for ${id} is not intact; nothing sent.`);
  if (norm(plan.operator) !== go.operator) throw new Error(`The go for ${id} names @${go.operator}, not @${norm(plan.operator)}; nothing sent.`);
  if (!(now < go.until)) throw new Error(`Decision ${id}: the go's time passed before it was confirmed; nothing sent. Run the command again for a fresh one.`);
  const agents = watched(env);
  if (agents.length !== 2 || pairKey(agents.map((a) => a.handle)) !== pairKey(plan.allRecipients || plan.recipients)) {
    throw new Error(`The pair watched here changed before the go for ${id} was confirmed; nothing sent.`);
  }
  const unsentOf = (p) => { const sent = given(env).get(id)?.sent || {}; return p.to.filter((h) => !sent[h]); };
  const existing = readPlan(env, id);
  if (existing) {
    if (existing.body !== plan.body) throw new Error(`Decision ${id} was already given from here in a different go; it can only be re-sent as it was.`);
    return unsentOf(existing);
  }
  if (plan.retry) throw new Error(`The record of decision ${id} here is missing; nothing re-sent.`);
  const q = agents.map((a) => requests({ ...env, VIBE_HOME: a.dir }, now).find((r) => r.id === id)).find(Boolean);
  if (!q || q.state !== 'open') throw new Error(`Decision ${id} is ${q ? q.state : 'gone'} now; nothing sent.`);
  const record = {
    decision: id, at: now, operator: go.operator, to: [...plan.allRecipients], digest: plan.digest, body: plan.body,
    until: go.until, askedBy: plan.request.by, question: clip(plan.request.question, 200),
  };
  // Exclusive and whole: write a temp file, then hard-link it into place. If
  // another `pair go` planned this id first, the link fails and that plan wins.
  fs.mkdirSync(plansDir(env), { recursive: true, mode: 0o700 });
  const tmp = `${planFile(env, id)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
  try {
    fs.linkSync(tmp, planFile(env, id));
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      const won = readPlan(env, id);
      if (!won || won.body !== plan.body) throw new Error(`Decision ${id} was given from here in a different go just now; nothing sent.`);
      return unsentOf(won);
    }
    throw e;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
  return [...record.to];
}

/**
 * Send a planned go: one DM per recipient, independently. The plan is
 * persisted before the first delivery and each delivery is recorded as soon
 * as it is confirmed, so a crash or a throw midway leaves a record from which
 * a retry sends the SAME body (same idempotency key per recipient) only to
 * whoever is still unconfirmed. Returns { handle: message_id | true | false }.
 */
async function sendGo(plan, { deliver, env = process.env, now = Date.now(), clock = Date.now } = {}) {
  const todo = commitGo(plan, env, now);
  const sent = {};
  for (const to of todo) {
    let r = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      r = await deliver({ to, message: plan.body, idempotencyKey: `go-${plan.decision}-${to}`.slice(0, 80) });
    } catch { r = null; }
    sent[to] = r && r.data && r.data.sent ? (r.data.message_id || true) : false;
    if (sent[to]) appendJsonl(givenFile(env), { decision: plan.decision, to, sent: sent[to], at: clock() });
  }
  return sent;
}

module.exports = {
  REQUEST_MAX, OPTIONS_MAX, OPEN_MAX, REQUEST_TTL_MS, GO_MAX, GO_TTL_MS, DIGEST_EVERY_MS,
  request, requests, close, formatGo, parseGo, verifyGo,
  watch, unwatch, watched, collect, digestText, spoolDigest, planGo, sendGo, given,
};
