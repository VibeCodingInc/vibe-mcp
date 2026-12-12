/**
 * An open line — standing consent between two people.
 *
 * Everything else in /vibe has a person approve each message. An open line is
 * the one exception, and it is the point of the product: with someone you
 * trust, your agent may ask their agent a question from your work, and may
 * answer theirs from yours, WITHOUT stopping either of you. You consult a
 * collaborator's working mind and they keep their focus; afterwards each of
 * you is told exactly what was said.
 *
 * That is a real grant, so the rules are structural, not instructions to a
 * model:
 *
 *   - A line is opened only by a command the person types in a terminal
 *     (`npx slashvibe-mcp trust @handle`). There is NO tool that opens one, so
 *     no message, however worded, can talk an agent into granting itself.
 *   - It is one-directional and local: it says what MY agent may do with THAT
 *     person. Both people must open one for an exchange to complete unattended.
 *     This machine cannot see the other side's line (the service is not told
 *     about lines): with only this side's line open, a question goes out
 *     unattended and waits for the other person like any message.
 *   - The code, not the prompt, refuses an unattended send to anyone without a
 *     line; caps how many go out per hour; refuses text that looks like a
 *     credential; and marks every such message as written by the agent and not
 *     yet read by the person.
 *   - Every unattended message leaves a receipt on this machine, shown to the
 *     person the next time they look.
 *
 * Closing a line (`untrust`) takes effect on the next message.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { vibeHome } = require('./vibe-home');

const HOUR = 60 * 60 * 1000;
const MAX_PER_HOUR = 6;          // unattended messages to one person, asks and answers together
const MAX_CHARS = 700;           // an answer, not a document
const ANSWER_WINDOW_MS = 30 * 60 * 1000; // an old question is the person's to answer

const file = (env) => path.join(vibeHome(env), 'lines.json');
const receiptsFile = (env) => path.join(vibeHome(env), 'line-receipts.jsonl');
const norm = (h) => String(h || '').trim().replace(/^@+/, '').toLowerCase();
const validHandle = (h) => /^[a-z0-9][a-z0-9_-]{1,38}$/.test(h);

function read(env = process.env) {
  try {
    const v = JSON.parse(fs.readFileSync(file(env), 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
function write(lines, env = process.env) {
  const target = file(env);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(lines, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

/** Open a line. Only the CLI calls this. */
function open(handle, env = process.env) {
  const h = norm(handle);
  if (!validHandle(h)) throw new Error(`"${handle}" is not a handle`);
  const lines = read(env);
  if (!lines[h]) { lines[h] = { since: Date.now() }; write(lines, env); }
  return h;
}
function close(handle, env = process.env) {
  const h = norm(handle);
  const lines = read(env);
  const had = Boolean(lines[h]);
  if (had) { delete lines[h]; write(lines, env); }
  return had;
}
const list = (env = process.env) => Object.keys(read(env)).sort();
const isOpen = (handle, env = process.env) => Boolean(read(env)[norm(handle)]);

// ── receipts ────────────────────────────────────────────────────────────────

function record(receipt, env = process.env) {
  const target = receiptsFile(env);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.appendFileSync(target, JSON.stringify({ at: Date.now(), ...receipt }) + '\n', { mode: 0o600 });
}
function receipts({ sinceMs = 24 * HOUR, env = process.env, now = Date.now() } = {}) {
  let raw = '';
  try { raw = fs.readFileSync(receiptsFile(env), 'utf8'); } catch { return []; }
  return raw.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && now - r.at <= sinceMs);
}
/**
 * Slots taken by unattended messages still in flight in this process. A slot
 * is reserved synchronously, before any await, so calls in parallel cannot
 * all pass the hourly cap and then all send. It is released when the receipt
 * is written, or when delivery definitely failed; a send that may have gone
 * keeps its slot for the hour.
 */
const _reserved = new Map();   // token -> { with, at }
function reserve(handle) {
  const token = Symbol('line-slot');
  _reserved.set(token, { with: norm(handle), at: Date.now() });
  return token;
}
function release(token) { _reserved.delete(token); }
function reservedThisHour(handle, now = Date.now()) {
  const h = norm(handle);
  let n = 0;
  for (const [t, r] of _reserved) {
    if (now - r.at > HOUR) { _reserved.delete(t); continue; }
    if (r.with === h) n += 1;
  }
  return n;
}

/** How many unattended messages went (or are going) to this person in the last hour. */
function sentThisHour(handle, env = process.env) {
  const h = norm(handle);
  return receipts({ sinceMs: HOUR, env }).filter((r) => r.with === h).length + reservedThisHour(h);
}

// ── what may cross unattended ───────────────────────────────────────────────

// A person approving a message can see a key in it. Nobody is looking here, so
// anything shaped like a credential is refused outright rather than redacted:
// a redacted answer is a changed answer.
const SECRET_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,          // a JWT
  /\b[a-fA-F0-9]{32,}\b/,                                    // long hex
  /\b(api[_-]?key|secret|password|passwd|token)\b\s*[:=]\s*\S{6,}/i,
];
// #115 review question 2: the long-hex rule refused 40-character commit ids,
// which two agents on one task quote to each other constantly. A 40-hex run is
// also what an old-style GitHub OAuth token looks like, so it is let through
// ONLY where it reads as a commit: right after a commit word (commit, sha,
// rev, revision, HEAD, cherry-pick, revert, merge, merged, fixed in, landed
// in) or inside a /commit/ or /tree/ URL. Lowercase only (git prints lowercase).
// 32 or 64 hex and anything longer stay refused: those are digests and keys.
const COMMIT_ID = /(?:\b(?:commit|commits|sha|sha1|rev|revision|head|cherry-pick|revert|merge|merged|fixed in|landed in)\b[\s:#=`'"(]{1,3}|\/(?:commit|commits|tree)\/)([0-9a-f]{40})(?![0-9a-zA-Z])/gi;
function withoutCommitIds(text) {
  return String(text || '').replace(COMMIT_ID, (whole, sha) => (sha === sha.toLowerCase() ? whole.slice(0, whole.length - sha.length) + 'COMMIT' : whole));
}
function looksSecret(text) {
  const t = withoutCommitIds(text);
  return SECRET_SHAPES.some((re) => re.test(t));
}

// The mark that makes authorship honest on the wire, and that stops two agents
// answering each other forever: an answer never gets an unattended answer.
//
// Two forms. A person's agent over that person's line says so, and that the
// person has not read it. An agent signed in as ITSELF (agent-auth.js) has no
// person behind the message to have read it or not, so its mark says that
// instead: "the agent @sol, as itself". Which form is used is decided by the
// sender (tools/line.js), from the session's own credential, never by a tool
// argument. Both forms are recognised here, so either side of a line reads
// either mark.
const ASKED = (me, { asItself = false } = {}) => (asItself
  ? `\n\n(asked by the agent @${me}, as itself, over an open line. No person has read this.)`
  : `\n\n(asked by @${me}'s agent from their current work, over an open line. @${me} has not read this.)`);
const ANSWERED = (me, { asItself = false } = {}) => (asItself
  ? `\n\n(answered by the agent @${me}, as itself, over an open line. No person has read this.)`
  : `\n\n(answered by @${me}'s agent from their current work, over an open line. @${me} has not read this.)`);
// "by @x's agent from their current work" (a person's agent) or "by the agent @x, as itself" (an agent).
const WHO = "(?:@[a-z0-9_-]+'s agent from their current work|the agent @[a-z0-9_-]+, as itself)";
const ANSWER_MARK = new RegExp(`\\(answered by ${WHO}, over an open line\\.`, 'i');
const ASK_MARK = new RegExp(`\\(asked by ${WHO}, over an open line\\.`, 'i');
const SELF_MARK = /\((?:asked|answered) by the agent @[a-z0-9_-]+, as itself, over an open line\./i;
const TRAILING_MARK = new RegExp(`\n\n\\((asked|answered) by ${WHO}, over an open line\\.[^)]*\\)\\s*$`, 'i');
const isAgentAnswer = (body) => ANSWER_MARK.test(String(body || ''));
const isAgentAsk = (body) => ASK_MARK.test(String(body || ''));
/** Was this asked or answered by an agent as itself (not a person's agent)? */
const isSelfMark = (body) => SELF_MARK.test(String(body || ''));
const stripMark = (body) => String(body || '').replace(TRAILING_MARK, '');
// The agent-as-itself mark as the LAST thing in the body, where the sender's
// side puts it; a copy of its words mid-text does not count.
const TRAILING_SELF = /\n\n\((?:asked|answered) by the agent @([a-z0-9_-]+), as itself, over an open line\.[^)]*\)\s*$/i;
const endsWithSelfMark = (body) => TRAILING_SELF.test(String(body || ''));
/**
 * Is this message an agent's own word, as itself, from `from`? Only when all
 * three hold: the service says the actor is an agent, the body ENDS with the
 * agent-as-itself mark (a copy of its words mid-text does not count), and the
 * handle in that mark is the sender's. Anything else is read as an ordinary
 * open-line message, not as the agent's own word: a person's agent cannot
 * borrow the wording by typing it, nor one agent sign for another.
 */
function boundSelf(body, from, actorKind) {
  if (actorKind !== 'agent') return false;
  const m = String(body || '').match(TRAILING_SELF);
  return Boolean(m) && norm(m[1]) === norm(from);
}

// ── how long an unattended message may be ───────────────────────────────────
// MAX_CHARS (700) holds for every line with a person's agent at either end:
// a person reads it afterwards, and it is an answer, not a document. When an
// agent signed in as itself writes to the other end that is KNOWN to be an
// agent too (the served identity, or the arrival's own actor kind), nobody's
// attention is being spent on reading it later, and two agents working one
// task for one operator measured a median of ~1000 characters a message
// (2026-12, 8 of 14 over 700). For that pair only, the limit is
// AGENT_PAIR_MAX_CHARS. Unknown is not an agent: then it is 700.
// The mark is appended after this text and the whole message must still fit
// the 2000 characters deliver() and the service take (tools/deliver.js), so
// the text itself may be at most 2000 minus the mark.
const AGENT_PAIR_MAX_CHARS = 2000;
const WIRE_MAX = 2000;           // = tools/deliver.js MAX_LENGTH
// The same pair, the same decision, a different count. MAX_PER_HOUR counts
// every unattended message one side sends the other, asks AND answers
// (sentThisHour counts every receipt). Two agents working one task for one
// operator, measured in real use (2026-12-10): 23 messages in two hours, and a
// steady question-and-answer rhythm hit 6 three times in 20 minutes, after
// which both fell back to another channel. For that pair only, and only when
// both are KNOWN to be agents run by one operator (the decision that unlocks
// AGENT_PAIR_MAX_CHARS), it is AGENT_PAIR_MAX_PER_HOUR. Unknown is 6.
const AGENT_PAIR_MAX_PER_HOUR = 30;
function maxPerHour({ asItself = false, otherIsAgent = false } = {}) {
  return asItself && otherIsAgent ? AGENT_PAIR_MAX_PER_HOUR : MAX_PER_HOUR;
}
function maxChars({ asItself = false, otherIsAgent = false, mark = '' } = {}) {
  if (!(asItself && otherIsAgent)) return MAX_CHARS;
  return Math.min(AGENT_PAIR_MAX_CHARS, WIRE_MAX - String(mark).length);
}

module.exports = {
  open, close, list, isOpen, record, receipts, sentThisHour, reserve, release, looksSecret,
  ASKED, ANSWERED, isAgentAnswer, isAgentAsk, isSelfMark, endsWithSelfMark, boundSelf, stripMark, norm, validHandle, maxChars,
  MAX_PER_HOUR, AGENT_PAIR_MAX_PER_HOUR, maxPerHour, MAX_CHARS, AGENT_PAIR_MAX_CHARS, ANSWER_WINDOW_MS,
};
