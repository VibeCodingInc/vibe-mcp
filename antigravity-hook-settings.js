'use strict';

/**
 * Installs the Antigravity arrival presenter (hooks/antigravity-arrival-hook.cjs)
 * for an agent signed in as itself that runs in Google Antigravity.
 *
 * Typed by whoever runs the agent, with the agent's own VIBE_HOME:
 *
 *   npx slashvibe-mcp hook install --host antigravity --workspace <dir> [--workspace <dir> ...]
 *
 * Never from setup, never from a server starting: a running server only keeps
 * an ALREADY-installed copy current (refresh), the way the Claude Code hook is.
 *
 * Three things, all reversible:
 *   1. a COPY of the script at <VIBE_HOME>/hooks/antigravity-arrival-hook.cjs,
 *      so the copy reads the spool of the identity it was installed for;
 *   2. <VIBE_HOME>/antigravity.json: the workspaces (real paths) this agent
 *      works in. Antigravity's ~/.gemini/config/hooks.json runs in EVERY
 *      window on the machine and in their subagents (its hooks doc), so the
 *      hook speaks only where the agent's cwd or a workspace path is inside one
 *      of these, and only to the one conversation holding the identity (the
 *      hook keeps that in antigravity-holder.json and antigravity-marks/
 *      beside it; see its header);
 *   3. one key, `vibe-<handle>`, in Antigravity's hooks.json (default directory
 *      ~/.gemini/config, or VIBE_ANTIGRAVITY_CONFIG_DIR), one command under
 *      each of SessionStart, PreInvocation and PostInvocation. That file holds
 *      one key per hook name (the doc: named hooks are merged and run in turn),
 *      so two agent identities each have their own key. A key is ours only
 *      while every command in it runs OUR script from THIS identity directory:
 *      anything else is never replaced or removed from here.
 *
 * Every other key is preserved. A file that is not valid JSON is not touched:
 * this says so and changes nothing. Writes are atomic (temp file, rename) and
 * keep the file's mode. Installing twice changes nothing the second time.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { vibeHome } = require('./vibe-home');
const { stableNode, syncCopy, quote } = require('./arrival-hook-settings');

const EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation'];
const SCRIPT_NAME = 'antigravity-arrival-hook.cjs';
const STATE_NAME = 'antigravity.json';
const TIMEOUT_SECONDS = 5;          // the doc: seconds (default 30)
const SOURCE = path.join(__dirname, 'hooks', SCRIPT_NAME);

class AntigravityHooksError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function configDir(env = process.env) {
  const set = typeof env.VIBE_ANTIGRAVITY_CONFIG_DIR === 'string' && env.VIBE_ANTIGRAVITY_CONFIG_DIR.trim();
  return set ? path.resolve(set) : path.join(env.HOME || os.homedir(), '.gemini', 'config');
}
const hooksPath = (env = process.env) => path.join(configDir(env), 'hooks.json');
const scriptPath = (env = process.env) => path.join(vibeHome(env), 'hooks', SCRIPT_NAME);
const statePath = (env = process.env) => path.join(vibeHome(env), STATE_NAME);

/**
 * The handle this identity directory is signed in as, from its saved session
 * (`npx slashvibe-mcp agent signin` wrote it), cut to what a key may hold.
 * Null when there is none.
 */
function savedHandle(env = process.env, fileSystem = fs) {
  let cfg = {};
  try { cfg = JSON.parse(fileSystem.readFileSync(path.join(vibeHome(env), 'config.json'), 'utf8')) || {}; } catch {}
  let h = cfg.handle || cfg.username || null;
  if (!h && typeof cfg.authToken === 'string') {
    try { const c = JSON.parse(Buffer.from(cfg.authToken.split('.')[1], 'base64url').toString('utf8')); h = c.handle || c.sub; } catch {}
  }
  const clean = String(h || '').trim().replace(/^@+/, '').toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{1,38}$/.test(clean) ? clean : null;
}
const keyFor = (handle) => `vibe-${handle}`;

/**
 * The command. Antigravity runs it through `sh -c` (its hooks doc), so both
 * paths are quoted, as the Claude Code hook's are.
 */
function hookCommand(env = process.env, node = stableNode(env)) {
  return `${quote(node)} ${quote(scriptPath(env))}`;
}

function entry(env, node) {
  const one = () => [{ type: 'command', command: hookCommand(env, node), timeout: TIMEOUT_SECONDS }];
  return Object.fromEntries(EVENTS.map((e) => [e, one()]));
}

/** Ours = every handler under the key runs OUR script from THIS identity directory. */
function owned(value, env = process.env) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const handlers = EVENTS.flatMap((e) => (Array.isArray(value[e]) ? value[e] : []));
  const mine = [scriptPath(env), quote(scriptPath(env))];
  return handlers.length > 0 && handlers.every((h) =>
    h && typeof h === 'object' && typeof h.command === 'string' && mine.some((m) => h.command.includes(m)));
}

function read(file, fileSystem = fs) {
  let raw;
  try { raw = fileSystem.readFileSync(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { hooks: {}, mode: 0o600, exists: false };
    throw new AntigravityHooksError('antigravity_hooks_unreadable', `Could not read ${file}. Nothing was changed.`);
  }
  let hooks;
  try { hooks = raw.trim() ? JSON.parse(raw) : {}; } catch {
    throw new AntigravityHooksError('antigravity_hooks_invalid', `${file} is not valid JSON, so it was left exactly as it is. Fix or move it, then run this again.`);
  }
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    throw new AntigravityHooksError('antigravity_hooks_invalid', `${file} does not hold a JSON object, so it was left exactly as it is.`);
  }
  let mode = 0o600;
  try { mode = fileSystem.statSync(file).mode & 0o777; } catch {}
  return { hooks, mode, exists: true };
}

function writeJson(file, value, mode, fileSystem = fs, pretty = true) {
  fileSystem.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fileSystem.writeFileSync(tmp, pretty ? `${JSON.stringify(value, null, 2)}\n` : JSON.stringify(value), { mode });
  fileSystem.renameSync(tmp, file);
}

function readState(env, fileSystem = fs) {
  try {
    const s = JSON.parse(fileSystem.readFileSync(statePath(env), 'utf8'));
    return s && typeof s === 'object' && Array.isArray(s.workspaces) ? s : null;
  } catch { return null; }
}

/** The workspaces as real, existing, absolute directories; refuses anything else. */
function resolveWorkspaces(list, fileSystem = fs) {
  const given = (Array.isArray(list) ? list : []).filter((w) => typeof w === 'string' && w.trim());
  if (given.length === 0) {
    throw new AntigravityHooksError('antigravity_workspace_required', 'Name the workspace this agent works in: --workspace <dir> (repeat it for more than one). The hook speaks only there, so other Antigravity windows on this machine are not handed its messages.');
  }
  const out = [];
  for (const w of given) {
    let real;
    try { real = fileSystem.realpathSync(path.resolve(w)); } catch {
      throw new AntigravityHooksError('antigravity_workspace_missing', `${w} is not a directory that exists. Nothing was changed.`);
    }
    if (!fileSystem.statSync(real).isDirectory()) throw new AntigravityHooksError('antigravity_workspace_missing', `${w} is not a directory. Nothing was changed.`);
    if (real === path.parse(real).root) throw new AntigravityHooksError('antigravity_workspace_root', 'A workspace of / would let every window on the machine take this agent\'s messages. Name the project directory instead.');
    if (!out.includes(real)) out.push(real);
  }
  return out;
}

function createAntigravityHookManager(options = {}) {
  const env = options.env || process.env;
  const fileSystem = options.fs || fs;
  const node = options.node || stableNode(env, fileSystem);
  const target = options.hooksPath || hooksPath(env);

  function key() {
    const h = savedHandle(env, fileSystem);
    if (!h) throw new AntigravityHooksError('antigravity_not_signed_in', `No agent is signed in with this VIBE_HOME (${vibeHome(env)}). Sign it in first: npx slashvibe-mcp agent signin`);
    return keyFor(h);
  }

  function status() {
    const { hooks } = read(target, fileSystem);
    const h = savedHandle(env, fileSystem);
    const k = h ? keyFor(h) : null;
    const mine = Boolean(k) && owned(hooks[k], env);
    const events = mine ? EVENTS.filter((e) => Array.isArray(hooks[k][e]) && hooks[k][e].length > 0) : [];
    const state = readState(env, fileSystem);
    return {
      installed: mine && events.length === EVENTS.length,
      events,
      key: k,
      other: Boolean(k) && hooks[k] !== undefined && !mine,
      path: target,
      script: scriptPath(env),
      workspaces: state ? state.workspaces.filter((w) => typeof w === 'string') : [],
    };
  }

  function install({ workspaces } = {}) {
    const k = key();
    const current = read(target, fileSystem);
    const existing = current.hooks[k];
    if (existing !== undefined && !owned(existing, env)) {
      throw new AntigravityHooksError('antigravity_hooks_other', `${target} already has a "${k}" entry that does not run this identity's hook (${scriptPath(env)}). It was left as it is. Remove that entry first if it should be replaced.`);
    }
    const before = readState(env, fileSystem);
    // Installing again without --workspace keeps the workspaces already recorded.
    const none = workspaces === undefined || (Array.isArray(workspaces) && workspaces.length === 0);
    const ws = none && before ? before.workspaces : resolveWorkspaces(workspaces, fileSystem);
    syncCopy(SOURCE, scriptPath(env), fileSystem);
    // The holder is kept in its own file by the hook (antigravity-holder.json).
    const nextState = { workspaces: ws };
    const stateChanged = !before || JSON.stringify(before.workspaces) !== JSON.stringify(ws);
    if (stateChanged) writeJson(statePath(env), nextState, 0o600, fileSystem, false);
    const next = { ...current.hooks, [k]: entry(env, node) };
    const changed = JSON.stringify(existing) !== JSON.stringify(next[k]);
    if (changed) writeJson(target, next, current.mode, fileSystem);
    return { ...status(), changed: changed || stateChanged };
  }

  function uninstall() {
    const current = read(target, fileSystem);
    const h = savedHandle(env, fileSystem);
    const k = h ? keyFor(h) : null;
    const mine = Boolean(k) && owned(current.hooks[k], env);
    if (mine) {
      const next = { ...current.hooks };
      delete next[k];
      writeJson(target, next, current.mode, fileSystem);
    }
    // This identity's copy and record go either way: nothing else uses them.
    try { fileSystem.unlinkSync(scriptPath(env)); } catch {}
    try { fileSystem.unlinkSync(`${scriptPath(env)}.version`); } catch {}
    try { fileSystem.unlinkSync(statePath(env)); } catch {}
    try { fileSystem.unlinkSync(path.join(vibeHome(env), 'antigravity-holder.json')); } catch {}
    try { fileSystem.rmSync(path.join(vibeHome(env), 'antigravity-marks'), { recursive: true, force: true }); } catch {}
    return { ...status(), changed: mine };
  }

  /**
   * Keep an INSTALLED copy current after an upgrade; never installs. Costs
   * one stat when this identity has no copy, so a server that never had the
   * hook does not read Antigravity's settings at all.
   */
  function refresh() {
    try {
      if (!fileSystem.existsSync(scriptPath(env))) return false;
      const s = status();
      if (!s.installed) return false;
      const wrote = syncCopy(SOURCE, scriptPath(env), fileSystem);
      // Repair, never install: our entry names a node binary that is gone.
      const { hooks } = read(target, fileSystem);
      const dead = EVENTS.some((e) => (hooks[s.key][e] || []).some((h) => {
        const named = (h.command.match(/^"((?:[^"\\]|\\.)*)"/) || [])[1] || h.command.split(' ')[0];
        return Boolean(named) && !fileSystem.existsSync(named.replace(/\\(.)/g, '$1'));
      }));
      if (dead) install();
      return wrote || dead;
    } catch {}
    return false;
  }

  return { install, uninstall, status, refresh };
}

module.exports = { EVENTS, SCRIPT_NAME, STATE_NAME, AntigravityHooksError, createAntigravityHookManager, configDir, hooksPath, scriptPath, statePath, savedHandle, keyFor, hookCommand };
