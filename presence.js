/**
 * Presence and arrival — the two things this process does between tool calls.
 *
 * While a session is open it says "this person is in a session" (a heartbeat
 * every 30s, only for a credential the server has verified), and it watches
 * the inbox so a message that arrives is put in front of the person while
 * they work (arrival.js).
 */

'use strict';

const config = require('./config');
const authStore = require('./auth-store');
const store = require('./store');
const arrival = require('./arrival');
const reach = require('./reach');
const line = require('./line');

let heartbeatInterval = null;
let pollTimer = null;
let sessionInitialized = false;

// ---- Poll cadence ---------------------------------------------------------
// One request (the threads list) per poll. Fast while the person is ACTIVE
// (any /vibe tool call in the last ACTIVE_WINDOW_MS), slower when idle: many
// sessions stay open for days, and every one of them polls. Worst-case time
// for a message to be noticed: 15s active, 60s idle.
const ACTIVE_WINDOW_MS = Number(process.env.VIBE_POLL_ACTIVE_WINDOW_MS) || 10 * 60 * 1000;
const CADENCE = { active: 15 * 1000, idle: 60 * 1000 };
let lastActivityAt = Date.now(); // the session starting is activity

/** Pure: the poll interval after `idleMs` without a tool call. */
function cadenceFor(idleMs) {
  return idleMs < ACTIVE_WINDOW_MS ? CADENCE.active : CADENCE.idle;
}

function noteActivity() {
  const wasIdle = cadenceFor(Date.now() - lastActivityAt) === CADENCE.idle;
  lastActivityAt = Date.now();
  // A pending idle timer would still fire on the slow cadence: re-arm on the
  // fast one the moment the person is back.
  if (wasIdle && pollTimer) { clearTimeout(pollTimer); schedule(); }
}

// With an open line, someone's agent may be waiting on this one: look every
// 10s however idle the person is.
function pollDelay() {
  const base = cadenceFor(Date.now() - lastActivityAt);
  try { return require('./line').list().length ? Math.min(base, 10 * 1000) : base; } catch { return base; }
}

function schedule() {
  const t = setTimeout(async () => {
    await poll();
    if (pollTimer) schedule(); // stop() clears the timer
  }, pollDelay());
  t.unref?.();
  pollTimer = t;
}

function start() {
  if (heartbeatInterval) return;
  initSession();
  heartbeatInterval = setInterval(sendHeartbeat, 30 * 1000);
  heartbeatInterval.unref?.();
  if (!pollTimer) schedule();
}

function stop() {
  if (heartbeatInterval) { clearInterval(heartbeatInterval); heartbeatInterval = null; }
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  config.clearSession();
}

// The handle we broadcast is the one the CREDENTIAL names, never one written
// in a config file.
async function initSession() {
  if (!config.isInitialized()) return;
  const handle = authStore.getHandle();
  if (!handle) return;
  const sessionId = config.getSessionId();
  store.setSessionId(sessionId);
  // Invisible (reach.js): nothing here may say "this person is in a session".
  // Registering is such a statement, so it waits until they are visible.
  if (reach.isInvisible()) return;
  await register(sessionId, handle);
  beat(handle);
}

async function register(sessionId, handle) {
  if (sessionInitialized) return;
  // An agent's session is the one its credential minted (agent-auth.js).
  // Registering here answers with a second token and saves it over the first,
  // and that one carries no agent identity. The heartbeat alone says "here".
  if (require('./agent-auth').isAgent()) { sessionInitialized = true; return; }
  const result = await store.registerSession(sessionId, handle);
  sessionInitialized = Boolean(result && result.success);
}

function beat(handle) {
  store.heartbeat(handle, config.getOneLiner() || '');
}

async function sendHeartbeat() {
  if (!config.isInitialized()) return;
  // Read on every beat, so `invisible` and `visible` take effect in open
  // sessions without a restart. The inbox poll is separate and keeps running:
  // being unseen must not make someone unreachable.
  if (reach.isInvisible()) return;
  const handle = authStore.getHandle();
  if (!handle) return;
  // Became visible in a session that started invisible: register once, then
  // beat as always (a failed registration never stopped the heartbeat before).
  if (!sessionInitialized) await register(config.getSessionId(), handle);
  beat(handle);
}

async function poll() {
  try {
    const handle = authStore.getHandle();
    if (!handle) return;
    const read = await store.getInboxResult(handle).catch(() => null);
    if (!read || read.ok !== true) return;
    await noteArrivals(handle, read.threads || []);
    // The person said they were stuck and the agent has not looked for anyone:
    // show them who they know is here. Costs nothing unless a marker is due.
    try {
      const { pickHere } = require('./session-start-hook.cjs');
      const { isHereNow } = require('./tools/_shared');
      const door = require('./door');
      await require('./near').check(handle, { store, pickHere, isHereNow, doorOf: (h) => door.of(h) });
    } catch {}
  } catch {
    // Best-effort: an arrival we missed is still unread in the conversation.
  }
}

/**
 * Someone wrote while the person was working: spool it for the arrival hook
 * and, where the host listens, push it through the channel. Only for a
 * VERIFIED session: an arrival names a sender to a person, and that is not
 * something to do on the strength of an unverified credential.
 */
/**
 * Known = an open line, a send recorded on this machine, or (checked once and
 * then remembered) any message of yours in the conversation, so someone you
 * wrote to from another device still reaches you here. Reading the
 * conversation does not mark it read.
 *
 * Three answers: true, false (the conversation was read and holds nothing of
 * yours), or null (it could not be read, so this says nothing either way).
 * store.getThread reports a failed read by value, an empty list carrying
 * readFailed, rather than by throwing; a throw counts as could-not-tell too.
 */
async function knows(me, them) {
  if (line.isOpen(them) || reach.isKnown(them)) return true;
  // An agent as itself always hears from whoever runs it (the operator the
  // service serves for it): that is where a go comes from (operator.js).
  if (await isMyOperator(them)) return true;
  let thread;
  try { thread = await store.getThread(me, them); } catch { return null; }
  if (!Array.isArray(thread) || thread.readFailed) return null;
  const mine = String(me).toLowerCase();
  if (thread.some((m) => String((m && m.from) || '').toLowerCase() === mine)) { reach.know(them); return true; }
  return false;
}

/** Is `them` the operator the service serves for THIS agent as itself? A person: never. */
async function isMyOperator(them) {
  try {
    const auth = require('./agent-auth');
    if (!auth.signedInAsAgent()) return false;
    const op = await auth.operatorOf(require('./config').getHandle());
    return Boolean(op) && op === line.norm(them);
  } catch { return false; }
}

const startedAt = Date.now();
let lastPruneAt = 0;
let waitingAtStart = null;

// ---- Parked: held back because the sender was not known ---------------------
// A message from someone knows() says the person has never written to waits,
// unread, instead of arriving mid-work. That is a hold, not a verdict: the
// moment the person comes to know them (writes to them, accepts their invite
// with setup --from, or opens a line; whichever process does it, it lands in
// reach.json or lines.json), the next look releases what was parked through
// the ordinary arrival path below, so the first exchange between two new
// people works both ways. Kept per sender: every parked id, and the newest
// parked thread row, because the inbox has one row per conversation and once
// the person writes back that row names their message, not the parked one.
const parked = new Map(); // sender (lowercase) -> { ids: Set, row }
const lower = (h) => String(h || '').toLowerCase();

/**
 * The platform says this person redeemed an invitation the person here gave
 * out (`invited_by_you`, served for the caller only; absent on an older
 * platform). That makes them someone the person knows, the same way writing to
 * them does: marked in reach.json (so `mute` undoes it) and returned true.
 * Only for a row that is theirs: the conversation's other person is the sender.
 * Returns whether this call is what made them known, so the arrival can say
 * "you invited them" once, the first time, and not on every message after.
 */
function knownByInvite(t) {
  if (!t || t.invitedByYou !== true || !t.lastFrom || lower(t.handle) !== lower(t.lastFrom)) return false;
  if (reach.isMuted(t.lastFrom)) return false;
  if (line.isOpen(t.lastFrom) || reach.isKnown(t.lastFrom)) return false;
  reach.know(t.lastFrom);
  return reach.isKnown(t.lastFrom);
}

function park(t) {
  const h = lower(t.lastFrom);
  const e = parked.get(h) || { ids: new Set(), row: null };
  e.ids.add(t.lastMessageId);
  e.row = { ...t };
  parked.set(h, e);
}
const isParked = (id) => { for (const e of parked.values()) if (e.ids.has(id)) return true; return false; };

/**
 * Release what was parked for senders the person now knows. Returns thread
 * rows to consider as arrivals in addition to the inbox's own.
 *
 * Per conversation, ONE message surfaces: the newest of theirs that is still
 * unread, carrying the unread count, so earlier parked ones show as "+N more
 * unread", not one by one. When the newest message in the conversation is
 * still theirs, the inbox row itself is that message, and releasing simply
 * stops excluding its id. When the person has written since (the usual way
 * they come to know someone), the row now names their own message, so the
 * parked row stands in for it. Nothing is released for a conversation that has
 * been read since, or for a muted person; quiet never reaches this (noteArrivals).
 */
function releaseParked(me, threads) {
  const extra = [];
  for (const [h, e] of parked) {
    // Parked before the platform said they redeemed this person's invitation
    // (a cached inbox, an older platform until now): that releases it too.
    if (!(line.isOpen(h) || reach.isKnown(h)) && !knownByInvite(threads.find((t) => t && lower(t.handle) === h))) continue;
    const id = e.row.lastMessageId;
    if (reach.isMuted(h)) { for (const x of e.ids) waitingAtStart.add(x); parked.delete(h); continue; }
    const row = threads.find((t) => t && lower(t.handle) === h);
    if (!row || !(row.unread > 0)) { parked.delete(h); continue; }
    if (lower(row.lastFrom) !== lower(me)) { parked.delete(h); continue; }
    if (waitingAtStart.has(id) || arrival.isClaimed(id) || arrival.isSpooled(id)) { parked.delete(h); continue; }
    // Kept until it is spooled (MAX_PER_SWEEP may defer it to a later look).
    extra.push({ ...e.row, unread: row.unread });
  }
  return extra;
}

async function noteArrivals(handle, threads) {
  if (!authStore.isVerified?.()) return;
  if (['0', 'off', 'false'].includes(String(process.env.VIBE_ARRIVALS || '').toLowerCase())) return;
  if (Date.now() - lastPruneAt > 60 * 60 * 1000) { lastPruneAt = Date.now(); arrival.prune(handle); }
  // rapport.js counts replies; most never pass through arrival.record (waiting, quiet, parked).
  arrival.countWaiting(threads, handle, { isMuted: (h) => reach.isMuted(h) });
  // Quiet: nothing surfaces. What comes in meanwhile is remembered as waiting,
  // so turning quiet off does not release a burst of old arrivals. What was
  // parked counts as waiting too: quiet is not undone by a release.
  if (reach.isQuiet()) {
    if (waitingAtStart === null) waitingAtStart = new Set();
    for (const t of threads) if (t.unread > 0 && t.lastMessageId) waitingAtStart.add(t.lastMessageId);
    for (const e of parked.values()) for (const x of e.ids) waitingAtStart.add(x);
    parked.clear();
    return;
  }
  // A reply the person drafted and left unchosen, to someone who wrote last:
  // said once, mid-session, by the arrival hook (unsent.js). From the rows
  // this poll already read; never pushed through a channel, it is not an arrival.
  try { if (!require('./agent-auth').isAgent()) require('./unsent').spool(threads, handle, { isMuted: (h) => reach.isMuted(h) }); } catch {}
  // The operator of an agent pair (operator.js): one digest at their next
  // pause of what the pair asked and answered, and any decision waiting for
  // them. Only where `pair watch` was run; anywhere else, not even a read.
  try { if (!require('./agent-auth').isAgent()) require('./operator').spoolDigest(handle); } catch {}
  // What was already unread on the FIRST look is "waiting" (shown when the
  // session opens), not an arrival. It is remembered by message id, so after
  // that first look a new id is an arrival whatever the two clocks say; only
  // the first look itself leans on timestamps, to catch a message that landed
  // between launch and the first poll.
  if (waitingAtStart === null) {
    const early = new Set(arrival.pickArrivals(threads, handle, { since: startedAt }).map((t) => t.lastMessageId));
    waitingAtStart = new Set(threads.filter((t) => t.unread > 0 && t.lastMessageId && !early.has(t.lastMessageId))
      .map((t) => t.lastMessageId));
    // The session-start hook shows what was waiting only from people the
    // person knows; from anyone else it says "someone is waiting" and nothing
    // more. Those are parked, not waiting, so that coming to know the sender
    // later in this session releases them (asked once each, at most
    // MAX_PER_SWEEP lookups, and only for senders not already known here).
    const unknown = arrival.pickArrivals(threads.filter((t) => waitingAtStart.has(t.lastMessageId) &&
      !reach.isMuted(t.lastFrom) && !line.isOpen(t.lastFrom) && !reach.isKnown(t.lastFrom)), handle);
    for (const t of unknown) {
      // Someone they invited is known now; what they wrote stays waiting (the
      // session-start line shows it), it is not parked.
      if (knownByInvite(t)) continue;
      if (await knows(handle, t.lastFrom) === false) { waitingAtStart.delete(t.lastMessageId); park(t); }
    }
    // "Waiting" is shown by the Claude Code session-start hook, which an agent
    // signed in as itself does not have (in Antigravity, nothing shows it).
    // So for such an agent only, what is unread on the first look from someone
    // it has an open line with, and still young enough to be answered
    // unattended (line.ANSWER_WINDOW_MS), is an arrival like any other: a
    // question sent a minute before the agent started can still be answered.
    // Older, or from anyone without a line, stays waiting. A person: unchanged.
    let agentSelf = false;
    try { agentSelf = require('./agent-auth').signedInAsAgent(); } catch {}
    if (agentSelf) {
      const now = Date.now();
      const operator = require('./operator');
      for (const t of threads) {
        if (!t || !waitingAtStart.has(t.lastMessageId) || reach.isMuted(t.lastFrom)) continue;
        // A go from its operator that still holds arrives too, however old:
        // it says until when it holds (operator.js verifyGo decides at render).
        const go = operator.parseGo(t.lastMessage);
        if (go && go.until > now && await isMyOperator(t.lastFrom)) { waitingAtStart.delete(t.lastMessageId); continue; }
        if (!line.isOpen(t.lastFrom)) continue;
        if (Number.isFinite(t.lastTimestamp) && now - t.lastTimestamp <= line.ANSWER_WINDOW_MS) waitingAtStart.delete(t.lastMessageId);
      }
    }
  }
  // Released rows stay in `parked` until spooled, so they are added after the
  // exclusion, not filtered by it.
  const released = releaseParked(handle, threads);
  const fresh = threads.filter((t) => !waitingAtStart.has(t.lastMessageId) && !isParked(t.lastMessageId)).concat(released);
  const wanted = arrival.pickArrivals(fresh, handle)
    .filter((t) => !arrival.isClaimed(t.lastMessageId) && !arrival.isSpooled(t.lastMessageId));
  // Only someone you know reaches you mid-work (reach.js). A muted person, or
  // someone you have never written to, stays waiting: remembered here so the
  // question is asked once per message, not once per poll. A conversation that
  // could not be read decides nothing, so that message is asked about again
  // on the next poll instead of being parked for the rest of the session.
  const candidates = [];
  for (const t of wanted) {
    if (reach.isMuted(t.lastFrom)) { waitingAtStart.add(t.lastMessageId); continue; }
    if (knownByInvite(t)) { t.introducedByInvite = true; candidates.push(t); continue; }
    const known = await knows(handle, t.lastFrom);
    if (known === true) candidates.push(t);
    else if (known === false) park(t);
  }
  if (candidates.length === 0) return;
  const allowed = new Set(candidates.map((t) => t.lastMessageId));
  const live = fresh.filter((t) => allowed.has(t.lastMessageId));
  const roster = await store.getActiveUsers().catch(() => []);
  let bindingFor = null;
  try { bindingFor = require('./tools/drafts').getReturnBinding; } catch {}
  // Two agents as themselves run by one operator read each other whole
  // (arrival.js pairsFor); empty for a person's session.
  // An inbox that serves no actor kind (production's thread list) gets it from
  // the sender's served identity, under arrival.js servedKinds' conditions.
  await arrival.servedKinds(live, handle).catch(() => {});
  const pairs = await arrival.pairsFor(live, handle).catch(() => new Set());
  // Only an agent as itself reads a go (operator.js); for it, the operator the
  // service serves for it, asked only when one of these rows looks like a go.
  // undefined = not an agent session: no go is read at all.
  let myOperator;
  try {
    const auth = require('./agent-auth');
    if (auth.signedInAsAgent()) myOperator = live.some((t) => require('./operator').parseGo(t.lastMessage)) ? await auth.operatorOf(handle) : null;
  } catch { myOperator = undefined; }
  const rows = arrival.record(live, handle, { roster, bindingFor, pairs, myOperator });
  if (rows.length && typeof global.vibeArrivalPush === 'function') global.vibeArrivalPush(rows);
}

module.exports = {
  start, stop, noteActivity, noteArrivals, cadenceFor, CADENCE, ACTIVE_WINDOW_MS,
  // test seams
  _pollDelayForTest: () => pollTimer?._idleTimeout ?? null,
  _setLastActivityForTest: (ts) => { lastActivityAt = ts; },
  _sendHeartbeatForTest: sendHeartbeat,
};
