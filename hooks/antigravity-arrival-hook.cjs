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
 * Antigravity's hook contract, from its own doc (agy-customizations
 * docs/hooks.md, shipped with Antigravity under ~/.gemini/antigravity-cli/
 * builtin/skills/): stdin is one JSON object with camelCase keys, among them
 * `hookEventName`, `conversationId`, `workspacePaths` and `cwd` (the agent's
 * working directory); stdout is one JSON object: `{}` to say nothing, or
 *
 *   {"injectSteps":[{"systemMessage":{"systemMessage":"<for the model>",
 *                    "metadata":{"user_markdown":"<shown, never read by the model>"}}}]}
 *
 * and, after PostInvocation only, "terminationBehavior": "force_continue" to
 * run the model again. The command runs through `sh -c`; `timeout` is seconds.
 *
 * WHO it speaks to. A hooks.json in ~/.gemini/config runs in EVERY Antigravity
 * window on the machine and in the subagents they spawn (measured: seven
 * windows and their subagents all raced for the same `.shown` claim, and the
 * agent the message was for never saw it). So it says nothing, and claims
 * nothing, unless:
 *   - the agent's cwd, or one of its workspace paths, is inside a workspace
 *     recorded for this identity at install (`--workspace`, antigravity.json
 *     beside the spool); and
 *   - its conversationId is the one holding this identity: the first
 *     conversation to run here is recorded as the holder, and another is
 *     quiet while the holder has run within HOLD_MS; after that it may take
 *     over. No conversationId, no output. The doc names no field that tells a
 *     subagent from its parent; a subagent has its own conversation, and this
 *     is what keeps it, or a sibling window, from taking the arrival.
 *
 * Same cost discipline as the Claude Code hook: NO dependencies, NO network,
 * NO credentials. One small read (antigravity.json) and one readdir when the
 * spool is empty; the holder's record is rewritten at most once a minute. It
 * is installed as a COPY at <VIBE_HOME>/hooks/antigravity-arrival-hook.cjs (antigravity-hook-
 * settings.js), so the spool is the sibling directory and the copy reads the
 * identity it was installed for. It needs nothing else from the package: a
 * Claude Code hook being removed must not break it, which is why the few
 * pieces it shares with that hook are copied here and pinned equal by a test
 * (tools/_antigravity-hook.test.js), not required from it.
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
const HOLD_MS = 30 * 60 * 1000;    // a holder that ran this recently keeps the identity
const TOUCH_MS = 60 * 1000;        // the holder's record is rewritten at most once a minute
const SAFE_CONVERSATION = /^[A-Za-z0-9_.:-]{1,128}$/;

function readState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s === 'object' && Array.isArray(s.workspaces) ? s : null;
  } catch { return null; }
}

function writeState(file, state) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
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

/**
 * Does this conversation hold the identity? Takes it if nobody holds it, or
 * the holder has not run within HOLD_MS. The record is re-read after a write,
 * so of two conversations taking over at once only the one written last holds.
 */
function holds(file, state, conversationId, now = Date.now()) {
  const h = state.holder && typeof state.holder === 'object' ? state.holder : null;
  const at = h && Number.isFinite(h.at) ? h.at : 0;
  if (h && h.conversationId === conversationId) {
    if (now - at >= TOUCH_MS) { try { writeState(file, { ...state, holder: { conversationId, at: now } }); } catch {} }
    return true;
  }
  if (h && now - at < HOLD_MS) return false;
  try { writeState(file, { ...state, holder: { conversationId, at: now } }); } catch { return false; }
  const after = readState(file);
  return Boolean(after && after.holder && after.holder.conversationId === conversationId);
}

// ── the line the person sees ────────────────────────────────────────────────
// Copied from hooks/arrival-hook.cjs, character for character: CTRL, ago(),
// headerLine() and shownLine() (a test compares the source text).
const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
function ago(ms) {
  if (!Number.isFinite(ms)) return '';
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
function headerLine(h, now = Date.now()) {
  const bits = [Number.isFinite(h.at) ? ago(now + (Number.isFinite(h.shift) ? h.shift : 0) - h.at) : '', h.invited ? 'you invited them' : ''].filter(Boolean).join('; ');
  // bare (arrival.js, codeFidelity): their words end the line as written.
  return `/vibe · Note from @${h.from}${bits ? ` (${bits})` : ''}, waiting at your pause: ${h.bare === true ? h.said : `"${h.said}"`}`;
}
function shownLine(row, now = Date.now()) {
  const h = row && row.header;
  const ok = h && typeof h === 'object' && typeof h.from === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(h.from) &&
    typeof h.said === 'string' && h.said.length <= 160 && !CTRL.test(h.said);
  // The fallback is the server's own line; C1 controls are stripped all the same.
  return ok ? headerLine(h, now) : (row && typeof row.line === 'string' ? row.line.replace(/[\u0080-\u009f]/g, ' ') : row && row.line);
}

/**
 * Antigravity renders `user_markdown` as markdown (the doc: "the UI renders it
 * inline"; the model never reads it), and the line carries other
 * people's words. Rendered, `![](https://...)` would fetch a URL when it is
 * shown (telling its owner the message was seen) and `[text](url)` would put
 * a link of theirs on screen. So every markdown and HTML character is shown
 * as itself. Claude Code prints its line as plain text and needs none of this.
 */
function asText(s) {
  return String(s).replace(/[\\`*_{}[\]()<>#!|~]/g, '\\$&');
}

function main() {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return quiet(); }
  if (!input || typeof input !== 'object' || !EVENTS.has(input.hookEventName)) return quiet();
  const conversationId = typeof input.conversationId === 'string' && SAFE_CONVERSATION.test(input.conversationId) ? input.conversationId : null;
  if (!conversationId) return quiet();
  const dir = process.env.VIBE_ARRIVALS_DIR || path.join(__dirname, '..', 'arrivals');
  const stateFile = path.join(dir, '..', 'antigravity.json');
  const state = readState(stateFile);
  if (!state || !inScope(input, state.workspaces)) return quiet();
  const now = Date.now();
  if (!holds(stateFile, state, conversationId, now)) return quiet();
  const rows = take(dir, now, { arrivalsOnly: true });
  if (rows.length === 0) return quiet();
  const context = rows.map((r) => r.context).join('\n\n');
  const shown = rows.map((r) => { try { return shownLine(r, now); } catch { return ''; } })
    .filter((l) => typeof l === 'string' && l).map(asText).join('\n\n');
  process.stdout.write(JSON.stringify({
    injectSteps: [{
      systemMessage: {
        systemMessage: context,
        ...(shown ? { metadata: { user_markdown: shown } } : {}),
      },
    }],
    // After the model's turn: run it again, so what arrived is read now
    // rather than at whatever comes next. Only when something was shown.
    ...(input.hookEventName === 'PostInvocation' ? { terminationBehavior: 'force_continue' } : {}),
  }) + '\n');
}

if (require.main === module) { try { main(); } catch { quiet(); } }
module.exports = { take, inScope, holds, readState, shownLine, headerLine, ago, asText, CTRL, TTL_MS, MAX, SAFE_ID, EVENTS, HOLD_MS, TOUCH_MS };
