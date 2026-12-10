#!/usr/bin/env node
/**
 * /vibe arrival hook for Google Antigravity — someone wrote to this agent.
 *
 * The spool the /vibe MCP server writes (arrival.js) is host-neutral; only
 * its presenter is not. hooks/arrival-hook.cjs presents it in Claude Code.
 * This file presents the same spool in Antigravity, for an AGENT signed in as
 * itself (agent-auth.js) that runs there: /vibe is still built for a person in
 * Claude Code, and nothing here is offered to one.
 *
 * Antigravity's hook contract (its agy-customizations docs/hooks.md): stdin is
 * one JSON object with camelCase keys (`hookEventName`, `conversationId`,
 * `cwd` (the agent's working directory), `workspacePaths`, `invocationNum`,
 * ...); stdout is one JSON object. The command runs through `sh -c`; the
 * `timeout` is in seconds.
 *
 * WHAT IT PRINTS, as measured, not as the doc says. `{}` to say nothing, or
 * exactly ONE injected step holding only the text for the model:
 *
 *   {"injectSteps":[{"systemMessage":{"systemMessage":"<every row, for the model>"}}]}
 *
 * plus, after PostInvocation only and only when something is shown,
 * "terminationBehavior": "force_continue", which runs the model again. The
 * doc offers `metadata.user_markdown` for text shown on screen and not to the
 * model. In three runs in a real Antigravity (2026-12-09 and 2026-12-10), the
 * model reported a plain step every time (5 of 5: SessionStart,
 * PostInvocation, and PreInvocation at invocations 0, 1 and 2) and never a
 * step from any output that carried user_markdown (0 of 4: with the model's
 * text in the same step, and as a second, screen-only step beside a plain
 * one, which then was not seen either). A step is claimed when it is printed
 * (take() writes `.shown`), so a step the model never reads is a message
 * lost: no metadata is printed, anywhere. There is no separate screen text:
 * whoever is watching sees what the host shows of that step (not measured).
 *
 * WHO it speaks to. A hooks.json in ~/.gemini/config runs in EVERY Antigravity
 * window on the machine and in the subagents they start. It says nothing, and
 * claims nothing, unless both hold:
 *   - the agent's cwd, or one of its workspace paths, is inside a workspace
 *     recorded for this identity at install (`--workspace`, antigravity.json
 *     beside the spool); and
 *   - its conversationId holds this identity (holds(), below).
 * Antigravity gives a hook nothing that ties a subagent to its parent: a
 * subagent has its own conversationId, its own directories, and the same cwd
 * and workspace paths. What was measured (3 of 3 runs) is timing: a
 * subagent's SessionStart comes while its parent is between PreInvocation
 * and PostInvocation, and it keeps running hooks after the parent's
 * PostInvocation, while the parent is idle. So the decision is made at
 * SessionStart and remembered (see holds()).
 *
 * Same cost discipline as the Claude Code hook: NO dependencies, NO network,
 * NO credentials. One small read (antigravity.json), one of the holder record,
 * one stat for a mark, a write of the holder record on the holder's own
 * events, and one readdir of the spool. It is installed as a COPY at
 * <VIBE_HOME>/hooks/antigravity-arrival-hook.cjs (antigravity-hook-
 * settings.js), so the spool is the sibling directory and the copy reads the
 * identity it was installed for. It needs nothing else from the package: a
 * Claude Code hook being removed must not break it, which is why the few
 * constants it shares with that hook are copied here and pinned equal by a
 * test (tools/_antigravity-hook.test.js), not required from it.
 *
 * Presentation only, exactly as in Claude Code: a message is claimed once per
 * machine with an atomic `wx` `<id>.shown` file (the same file the Claude Code
 * hook and the channel push claim, so a row shown by one presenter is never
 * shown by another) and printed. No receipt, no read state, nothing told to
 * the platform. No turn recording, no note-back reminders and no stuck nudge
 * here: those are features of a person's session in Claude Code.
 *
 * vibe_wait (tools/wait.js) uses take() from this file too, so an agent that
 * holds the line and a hook that shows the line choose rows the same way.
 */
'use strict';

const fs = require('fs');
const path = require('path');

// = hooks/arrival-hook.cjs TTL_MS, MAX and the id shape (a test pins them).
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX = 3;
const SAFE_ID = /^[A-Za-z0-9_-]{4,80}$/;
const EVENTS = new Set(['SessionStart', 'PreInvocation', 'PostInvocation']);

function quiet() { process.stdout.write('{}\n'); }

/**
 * Up to `max` rows: unclaimed, well-formed, under a day old, oldest first (by
 * when they were spooled, `row.at`), claimed here.
 *
 * Skipped and left unclaimed, for the presenter they belong to: a row made for
 * one Claude Code session (`row.session`: who is near, after that person said
 * they were stuck) and a reply a person drafted and left unchosen (`kind:
 * 'unsent'`). `arrivalsOnly` (this hook and vibe_wait) also leaves every other
 * note the package writes for a person to see (a row with any `kind`, such as
 * `told`): an agent is shown only what ARRIVED.
 *
 * A row is claimed only once it has been read and checked, and every row
 * claimed is returned: nothing is claimed here that is then not shown.
 */
function take(dir, now = Date.now(), { max = MAX, arrivalsOnly = false } = {}) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const shown = new Set(names.filter((n) => n.endsWith('.shown')).map((n) => n.slice(0, -6)));
  const ready = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (shown.has(id) || !SAFE_ID.test(id)) continue;
    let row;
    try { row = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!row || typeof row !== 'object' || typeof row.context !== 'string' || !(now - row.at <= TTL_MS)) continue;
    if (typeof row.session === 'string' || row.kind === 'unsent') continue;
    if (arrivalsOnly && row.kind !== undefined && row.kind !== null) continue;
    ready.push({ id, row });
  }
  ready.sort((a, b) => a.row.at - b.row.at || (a.id < b.id ? -1 : 1));
  const rows = [];
  for (const { id, row } of ready) {
    if (rows.length >= max) break;
    try { fs.closeSync(fs.openSync(path.join(dir, `${id}.shown`), 'wx', 0o600)); } catch { continue; }
    rows.push(row);
  }
  return rows;
}


// ── who this hook speaks to (see the header) ────────────────────────────────
const HOLD_MS = 30 * 60 * 1000;    // a holder that has not run this long may be replaced
const SAFE_CONVERSATION = /^[A-Za-z0-9_.:-]{1,128}$/;
const HOLDER_NAME = 'antigravity-holder.json';   // beside antigravity.json
const MARKS_NAME = 'antigravity-marks';          // one file per conversation that may not hold

function readState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s === 'object' && Array.isArray(s.workspaces) ? s : null;
  } catch { return null; }
}

function real(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** Is the agent's cwd or one of its workspace paths inside a recorded workspace? */
function inScope(input, workspaces) {
  const mine = workspaces.filter((w) => typeof w === 'string' && path.isAbsolute(w));
  if (mine.length === 0) return false;
  const theirs = [input.cwd, ...(Array.isArray(input.workspacePaths) ? input.workspacePaths : [])]
    .filter((p) => typeof p === 'string' && path.isAbsolute(p)).slice(0, 20).map(real);
  return theirs.some((p) => mine.some((w) => p === w || p.startsWith(w.endsWith(path.sep) ? w : w + path.sep)));
}

/** The holder record: { conversationId, at, mid } or null. */
function readHolder(file) {
  try {
    const h = JSON.parse(fs.readFileSync(file, 'utf8'));
    return h && typeof h === 'object' && typeof h.conversationId === 'string' && Number.isFinite(h.at) ? { conversationId: h.conversationId, at: h.at, mid: h.mid === true } : null;
  } catch { return null; }
}

/** Atomic: a whole record or the old one, never half of one. */
function writeHolder(file, holder) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(holder), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch { try { fs.unlinkSync(tmp); } catch {} return false; }
}

// A conversation's mark is its own file, created with `wx`: there is no shared
// list to read, change and write back, so a holder's write a few milliseconds
// later cannot lose a mark (the parent's and the subagent's hooks run that
// close together). The name is the id in hex: safe whatever the id holds.
const markFile = (dir, conversationId) => path.join(dir, Buffer.from(conversationId, 'utf8').toString('hex'));
function isMarked(dir, conversationId, now) {
  try { return now - fs.statSync(markFile(dir, conversationId)).mtimeMs < TTL_MS; } catch { return false; }
}
function mark(dir, conversationId, now) {
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
  try { fs.closeSync(fs.openSync(markFile(dir, conversationId), 'wx', 0o600)); } catch {}
  // Old marks go when a new one is made (rare: a SessionStart mid-invocation).
  try {
    for (const n of fs.readdirSync(dir)) {
      const f = path.join(dir, n);
      try { if (now - fs.statSync(f).mtimeMs >= TTL_MS) fs.unlinkSync(f); } catch {}
    }
  } catch {}
}

/**
 * Does this conversation hold the identity, after this event?
 *
 *   - The holder holds. Each of its events rewrites its record: when, and
 *     whether it is mid-invocation (after its PreInvocation, before its
 *     PostInvocation).
 *   - A conversation whose SessionStart comes while the holder is
 *     mid-invocation is marked: a subagent of the holder (measured), or a
 *     second window opened while the first was working. Marked, it is quiet,
 *     and may take over only once the holder is stale.
 *   - Any other conversation, on SessionStart or PreInvocation, takes over at
 *     once when the holder is not mid-invocation: a new session in the
 *     workspace does not wait for the old one to go stale.
 *   - While the holder is mid-invocation, nobody else takes over.
 *   - Stale (no event from the holder for HOLD_MS) frees the identity for
 *     anyone, marked or not, on any event. A mid-invocation flag left behind
 *     (a crash, a cancel, a PostInvocation that never came) is no longer
 *     touched, so it is stale after HOLD_MS like any other record.
 * A takeover is read back after it is written: of two at once, only the one
 * written last holds.
 */
function holds(holderFile, marksDir, conversationId, event, now = Date.now()) {
  const h = readHolder(holderFile);
  const stale = !h || !(now - h.at < HOLD_MS);
  const midAfter = event === 'PreInvocation';
  if (h && h.conversationId === conversationId) {
    writeHolder(holderFile, { conversationId, at: now, mid: midAfter });
    return true;
  }
  if (!stale) {
    if (h.mid) {
      if (event === 'SessionStart') mark(marksDir, conversationId, now);
      return false;
    }
    if (event === 'PostInvocation' || isMarked(marksDir, conversationId, now)) return false;
  }
  if (!writeHolder(holderFile, { conversationId, at: now, mid: midAfter })) return false;
  const after = readHolder(holderFile);
  return Boolean(after && after.conversationId === conversationId);
}

function main() {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return quiet(); }
  if (!input || typeof input !== 'object' || !EVENTS.has(input.hookEventName)) return quiet();
  const conversationId = typeof input.conversationId === 'string' && SAFE_CONVERSATION.test(input.conversationId) ? input.conversationId : null;
  if (!conversationId) return quiet();
  const dir = process.env.VIBE_ARRIVALS_DIR || path.join(__dirname, '..', 'arrivals');
  const home = path.join(dir, '..');
  const state = readState(path.join(home, 'antigravity.json'));
  if (!state || !inScope(input, state.workspaces)) return quiet();
  const now = Date.now();
  if (!holds(path.join(home, HOLDER_NAME), path.join(home, MARKS_NAME), conversationId, input.hookEventName, now)) return quiet();
  const rows = take(dir, now, { arrivalsOnly: true });
  if (rows.length === 0) return quiet();
  process.stdout.write(JSON.stringify({
    // One plain step, every row in it (see the header: nothing else reaches the model).
    injectSteps: [{ systemMessage: { systemMessage: rows.map((r) => r.context).join('\n\n') } }],
    // After the model's turn: run it again, so what arrived is read now
    // rather than at whatever comes next. Only when something was shown.
    ...(input.hookEventName === 'PostInvocation' ? { terminationBehavior: 'force_continue' } : {}),
  }) + '\n');
}

if (require.main === module) { try { main(); } catch { quiet(); } }
module.exports = { take, inScope, holds, readState, readHolder, isMarked, markFile, TTL_MS, MAX, SAFE_ID, EVENTS, HOLD_MS, HOLDER_NAME, MARKS_NAME };
