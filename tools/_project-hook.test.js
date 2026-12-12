'use strict';
// #115 / PR #116 "before this merges": the Claude Code arrival hook for an
// agent identity, in ONE project (hook install --project <dir>). Everything
// here runs against temp directories: no real settings file is read or
// written, and no hook is installed anywhere a session would run it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const { createArrivalHookManager, IDENTITY_ENV, EVENTS, scriptPath, syncScript } = require('../arrival-hook-settings');

function world() {
  const home = tmp('vibe-ph-home-');
  const claude = path.join(home, '.claude');
  fs.mkdirSync(claude, { recursive: true });
  const userSettings = path.join(claude, 'settings.json');
  fs.writeFileSync(userSettings, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo theirs' }] }] } }));
  const project = tmp('vibe-ph-project-');
  const agentHome = tmp('vibe-ph-agent-');
  const env = { HOME: home, CLAUDE_CONFIG_DIR: claude, VIBE_HOME: agentHome, PATH: process.env.PATH };
  return { home, claude, userSettings, project, agentHome, env, before: fs.readFileSync(userSettings, 'utf8') };
}

test('project install: handlers and the identity marker go into <dir>/.claude/settings.local.json only', () => {
  const w = world();
  const m = createArrivalHookManager({ env: w.env, projectDir: w.project, node: '/usr/bin/node' });
  const r = m.install();
  assert.equal(r.installed, true);
  assert.equal(r.scope, 'project');
  assert.equal(r.path, path.join(w.project, '.claude', 'settings.local.json'));
  const s = JSON.parse(fs.readFileSync(r.path, 'utf8'));
  assert.equal(s.env[IDENTITY_ENV], w.agentHome);
  for (const e of EVENTS) assert.equal(s.hooks[e][0].hooks[0].command.includes(scriptPath(w.env)), true);
  assert.equal(fs.readFileSync(w.userSettings, 'utf8'), w.before, 'the machine-wide settings are untouched');
  assert.equal(m.install().changed, false, 'idempotent');
});

test('project install keeps what the file already had; uninstall removes only ours and keeps the shared copy', () => {
  const w = world();
  const target = path.join(w.project, '.claude', 'settings.local.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, env: { FOO: '1' } }));
  const m = createArrivalHookManager({ env: w.env, projectDir: w.project, node: '/usr/bin/node' });
  m.install();
  const r = m.uninstall();
  assert.equal(r.changed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { permissions: { allow: ['Bash(ls)'] }, env: { FOO: '1' } });
  assert.ok(fs.existsSync(scriptPath(w.env)), 'another project may still use this identity\'s copy');
});

test('one identity per project: a project that names another identity is refused, untouched', () => {
  const w = world();
  const target = path.join(w.project, '.claude', 'settings.local.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const theirs = JSON.stringify({ env: { [IDENTITY_ENV]: '/some/other/identity' } });
  fs.writeFileSync(target, theirs);
  const m = createArrivalHookManager({ env: w.env, projectDir: w.project, node: '/usr/bin/node' });
  assert.throws(() => m.install(), (e) => e.code === 'project_identity_taken');
  assert.equal(fs.readFileSync(target, 'utf8'), theirs);
});

test('--project must be an existing directory; a symlink names the same project', () => {
  const w = world();
  assert.throws(() => createArrivalHookManager({ env: w.env, projectDir: path.join(w.project, 'nope') }), (e) => e.code === 'project_dir_invalid');
  const link = path.join(tmp('vibe-ph-link-'), 'p');
  fs.symlinkSync(w.project, link);
  const r = createArrivalHookManager({ env: w.env, projectDir: link, node: '/usr/bin/node' }).install();
  assert.equal(r.path, path.join(w.project, '.claude', 'settings.local.json'));
});

function runHook(home, input, extraEnv) {
  syncScript({ VIBE_HOME: home });
  const script = scriptPath({ VIBE_HOME: home });
  const out = spawnSync(process.execPath, [script], { input: JSON.stringify(input), env: { PATH: process.env.PATH, ...extraEnv }, encoding: 'utf8' });
  return JSON.parse(out.stdout || '{}');
}
function spoolOne(home, id) {
  const dir = path.join(home, 'arrivals');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, to: 'me', from: 'kit', at: Date.now(), context: `/vibe — note ${id}`, line: `/vibe · note ${id}` }));
  return dir;
}

test('every arrival hook copy stands down in a project that names a different identity', () => {
  const person = tmp('vibe-ph-person-');
  const agent = tmp('vibe-ph-agent2-');
  const dir = spoolOne(person, 'msgperson1');
  const input = { hook_event_name: 'PostToolUse', session_id: 's1' };
  // The person's machine-wide copy, run inside the agent's project.
  const there = runHook(person, input, { [IDENTITY_ENV]: agent });
  assert.equal(there.hookSpecificOutput, undefined, 'nothing presented');
  assert.equal(fs.existsSync(path.join(dir, 'msgperson1.shown')), false, 'nothing claimed: it stays for the person');
  // The same copy with no marker (an ordinary project): presented once.
  const home = runHook(person, input, {});
  assert.match(home.hookSpecificOutput.additionalContext, /note msgperson1/);
  // The agent's own copy in its own project presents its own spool.
  spoolOne(agent, 'msgagent1');
  const own = runHook(agent, input, { [IDENTITY_ENV]: agent });
  assert.match(own.hookSpecificOutput.additionalContext, /note msgagent1/);
});

function cli(args, env) {
  return spawnSync(process.execPath, [path.join(ROOT, 'cli.js'), ...args], { env: { PATH: process.env.PATH, VIBE_SETUP_NO_AUTORUN: '1', ...env }, encoding: 'utf8' });
}

test('cli: an agent identity cannot install machine-wide; --project installs there only', () => {
  const w = world();
  const agentEnv = { ...w.env, VIBE_AGENT_HANDLE: 'sol' };
  const wide = cli(['hook', 'install'], agentEnv);
  assert.equal(wide.status, 1);
  assert.match(wide.stderr, /This is an agent identity .* --project <dir>/);
  assert.equal(fs.readFileSync(w.userSettings, 'utf8'), w.before);
  const scoped = cli(['hook', 'install', '--project', w.project], agentEnv);
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.match(scoped.stdout, /installed for this identity in one project only/);
  assert.ok(fs.existsSync(path.join(w.project, '.claude', 'settings.local.json')));
  assert.equal(fs.readFileSync(w.userSettings, 'utf8'), w.before);
  const status = cli(['hook', 'status', '--project', w.project], agentEnv);
  assert.match(status.stdout, /is installed in that project for this identity/);
  const gone = cli(['hook', 'uninstall', '--project', w.project], agentEnv);
  assert.match(gone.stdout, /removed from that project/);
});
