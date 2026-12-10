'use strict';

/**
 * Installs the Antigravity arrival presenter (hooks/antigravity-arrival-hook.cjs)
 * for an agent signed in as itself that runs in Google Antigravity.
 *
 * Typed by whoever runs the agent: `npx slashvibe-mcp hook install --host
 * antigravity`, with the agent's own VIBE_HOME. Never from setup, never from
 * a server starting: a running server only keeps an ALREADY-installed copy
 * current (refresh), the way the Claude Code hook is kept current.
 *
 * Two things, both reversible:
 *   1. a COPY of the script at <VIBE_HOME>/hooks/antigravity-arrival-hook.cjs,
 *      so the command is a plain `node <file>` and the copy reads the spool of
 *      the identity it was installed for;
 *   2. one key, `vibe`, in Antigravity's hooks.json (default directory
 *      ~/.gemini/config, or VIBE_ANTIGRAVITY_CONFIG_DIR), one command under
 *      each of SessionStart, PreInvocation and PostInvocation. That file holds
 *      one key per owner (vibe-room keeps its own beside it), so ownership is
 *      the key, and the key is ours only while it runs OUR script from THIS
 *      identity directory: an entry for another VIBE_HOME is never replaced
 *      or removed from here.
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

const KEY = 'vibe';
const EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation'];
const SCRIPT_NAME = 'antigravity-arrival-hook.cjs';
const TIMEOUT_SECONDS = 5;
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

/**
 * The command. The working Antigravity hook on this machine (vibe-room) names
 * its script unquoted, `node /path/to/hook.cjs`, and whether Antigravity runs
 * a command through a shell is not something this package could confirm. So a
 * command whose two paths are plain stays unquoted (it works either way), and
 * only a path with a space or another special character is quoted, as the
 * Claude Code hook's always is.
 */
function hookCommand(env = process.env, node = stableNode(env)) {
  const plain = (p) => /^[A-Za-z0-9_./-]+$/.test(p);
  const script = scriptPath(env);
  return plain(node) && plain(script) ? `${node} ${script}` : `${quote(node)} ${quote(script)}`;
}

function entry(env, node) {
  const one = () => [{ type: 'command', command: hookCommand(env, node), timeout: TIMEOUT_SECONDS }];
  return Object.fromEntries(EVENTS.map((e) => [e, one()]));
}

/** Ours = the `vibe` key, every handler in it running OUR script from THIS identity directory. */
function owned(value, env = process.env) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const handlers = Object.values(value).flatMap((v) => (Array.isArray(v) ? v : [v]));
  return handlers.length > 0 && handlers.every((h) =>
    h && typeof h === 'object' && typeof h.command === 'string' && h.command.includes(scriptPath(env)));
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

function write(file, hooks, mode, fileSystem = fs) {
  fileSystem.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fileSystem.writeFileSync(tmp, `${JSON.stringify(hooks, null, 2)}\n`, { mode });
  fileSystem.renameSync(tmp, file);
}

function createAntigravityHookManager(options = {}) {
  const env = options.env || process.env;
  const fileSystem = options.fs || fs;
  const node = options.node || stableNode(env, fileSystem);
  const target = options.hooksPath || hooksPath(env);

  function status() {
    const { hooks } = read(target, fileSystem);
    const mine = owned(hooks[KEY], env);
    const events = mine ? EVENTS.filter((e) => Array.isArray(hooks[KEY][e]) && hooks[KEY][e].length > 0) : [];
    return {
      installed: mine && events.length === EVENTS.length,
      events,
      other: hooks[KEY] !== undefined && !mine,
      path: target,
      script: scriptPath(env),
    };
  }

  function install() {
    const current = read(target, fileSystem);
    const existing = current.hooks[KEY];
    if (existing !== undefined && !owned(existing, env)) {
      throw new AntigravityHooksError('antigravity_hooks_other', `${target} already has a "${KEY}" entry that does not run this identity's hook (${scriptPath(env)}). It was left as it is. Remove that entry first if it should be replaced.`);
    }
    syncCopy(SOURCE, scriptPath(env), fileSystem);
    const next = { ...current.hooks, [KEY]: entry(env, node) };
    const changed = JSON.stringify(existing) !== JSON.stringify(next[KEY]);
    if (changed) write(target, next, current.mode, fileSystem);
    return { ...status(), changed };
  }

  function uninstall() {
    const current = read(target, fileSystem);
    const mine = owned(current.hooks[KEY], env);
    if (mine) {
      const next = { ...current.hooks };
      delete next[KEY];
      write(target, next, current.mode, fileSystem);
    }
    // This identity's copy goes either way: nothing else runs it.
    try { fileSystem.unlinkSync(scriptPath(env)); } catch {}
    try { fileSystem.unlinkSync(`${scriptPath(env)}.version`); } catch {}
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
      if (!status().installed) return false;
      const wrote = syncCopy(SOURCE, scriptPath(env), fileSystem);
      // Repair, never install: our entry names a node binary that is gone.
      const { hooks } = read(target, fileSystem);
      const dead = EVENTS.some((e) => (hooks[KEY][e] || []).some((h) => {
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

module.exports = { KEY, EVENTS, SCRIPT_NAME, AntigravityHooksError, createAntigravityHookManager, configDir, hooksPath, scriptPath, hookCommand };
