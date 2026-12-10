'use strict';

const fs = require('node:fs');

const { createHookSettingsManager, HookSettingsError } = require('./session-start-hook-settings');
const { createArrivalHookManager } = require('./arrival-hook-settings');

// Two hooks, one switch. SessionStart shows what was WAITING when a session
// opens; the arrival hook shows what ARRIVES while you work (arrival.js).
function arrivalLine(result) {
  return result.installed
    ? `/vibe arrival hook is installed — a message reaches you at your next prompt or tool call.\n${result.script}\n`
    : `/vibe arrival hook is not installed.\n`;
}

function printStatus(result) {
  if (result.installed) {
    process.stdout.write(
      `/vibe read-only SessionStart resurfacing is installed.\n${result.path}\n`
    );
  } else {
    process.stdout.write(
      `/vibe read-only SessionStart resurfacing is not installed.\n${result.path}\n`
    );
  }
}

/**
 * `--host antigravity` (or `--host=antigravity`): the Antigravity presenter
 * for an agent signed in as itself (antigravity-hook-settings.js), and only
 * that; the Claude Code hooks are not touched. No flag: Claude Code, as before.
 */
function hostOf(args) {
  const i = args.indexOf('--host');
  const named = i >= 0 ? args[i + 1] : (args.find((a) => /^--host=/.test(a)) || '').slice(7);
  return named ? String(named).toLowerCase() : null;
}

/** Every `--workspace <dir>` / `--workspace=<dir>`, in order. */
function workspacesOf(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--workspace' && i + 1 < args.length) out.push(String(args[++i]));
    else if (a.startsWith('--workspace=')) out.push(a.slice('--workspace='.length));
  }
  return out;
}

function antigravityLine(result) {
  if (result.installed) return `/vibe Antigravity arrival hook (for an agent as itself) is installed, key "${result.key}".\n${result.path}\n${result.script}\n${result.workspaces.length ? `It speaks only in: ${result.workspaces.join(', ')}\n` : ''}`;
  if (result.other) return `/vibe Antigravity arrival hook: ${result.path} has a "${result.key}" entry that does not run this identity directory's hook.\n`;
  return '/vibe Antigravity arrival hook (for an agent as itself) is not installed.\n';
}

function runAntigravity(action, args = []) {
  const { createAntigravityHookManager } = require('./antigravity-hook-settings');
  const manager = createAntigravityHookManager();
  if (action === 'install') {
    const r = manager.install({ workspaces: workspacesOf(args) });
    process.stdout.write(r.changed
      ? `/vibe Antigravity arrival hook installed for this identity, key "${r.key}". In Antigravity, a message to this agent is shown at its next step, in one conversation working in ${r.workspaces.join(', ')}; nothing is marked read.\n${r.path}\n`
      : '/vibe Antigravity arrival hook was already installed.\n');
    return;
  }
  if (action === 'uninstall') {
    const r = manager.uninstall();
    process.stdout.write(r.changed ? '/vibe Antigravity arrival hook removed.\n'
      : (r.other ? antigravityLine(r) + 'It was left as it is.\n' : '/vibe Antigravity arrival hook was not installed.\n'));
    return;
  }
  if (action === 'status') { process.stdout.write(antigravityLine(manager.status())); return; }
  throw new HookSettingsError('hook_command_invalid', { message: 'Usage: npx slashvibe-mcp hook <install|status|uninstall> [--host antigravity --workspace <dir>]' });
}

async function run(args = []) {
  const action = args[0];
  const host = hostOf(args.slice(1));
  if (host !== null && action !== 'run') {
    if (host === 'antigravity') return runAntigravity(action, args.slice(1));
    if (host !== 'claude-code' && host !== 'claude') {
      throw new HookSettingsError('hook_command_invalid', { message: `Unknown host "${host}". Hosts: claude-code (the default), antigravity.` });
    }
  }
  if (action === 'run') {
    const hook = require('./session-start-hook.cjs');
    await hook.main();
    return;
  }

  const manager = createHookSettingsManager();
  const arrivals = createArrivalHookManager();
  if (action === 'install') {
    const result = manager.install();
    const arrived = arrivals.install();
    process.stdout.write(
      arrived.changed
        ? `/vibe arrival hook installed — while you work, a message reaches you at your next prompt or tool call. It reads a local file only; nothing is marked read.\n`
        : `/vibe arrival hook was already installed.\n`
    );
    process.stdout.write(
      result.changed
        ? `/vibe read-only SessionStart resurfacing installed. Restart Claude Code, then use /hooks to verify it.\n`
        : `/vibe read-only SessionStart resurfacing was already installed.\n`
    );
    return;
  }
  if (action === 'uninstall') {
    const result = manager.uninstall();
    const arrived = arrivals.uninstall();
    process.stdout.write(arrived.changed ? `/vibe arrival hook removed.\n` : `/vibe arrival hook was not installed.\n`);
    process.stdout.write(
      result.changed
        ? `/vibe read-only SessionStart resurfacing removed.\n`
        : `/vibe read-only SessionStart resurfacing was not installed.\n`
    );
    return;
  }
  if (action === 'status') {
    printStatus(manager.status());
    process.stdout.write(arrivalLine(arrivals.status()));
    // Antigravity is reported only when this identity has a copy installed:
    // a person's `hook status` does not read another host's settings.
    try {
      const ag = require('./antigravity-hook-settings');
      if (fs.existsSync(ag.scriptPath())) process.stdout.write(antigravityLine(ag.createAntigravityHookManager().status()));
    } catch (e) { if (e && e.code && String(e.code).startsWith('antigravity_')) process.stdout.write(`${e.message}\n`); }
    return;
  }

  throw new HookSettingsError('hook_command_invalid', {
    message: 'Usage: npx slashvibe-mcp hook <install|status|uninstall> [--host antigravity --workspace <dir>]',
  });
}

module.exports = { run };
