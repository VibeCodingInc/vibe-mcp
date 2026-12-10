'use strict';
// The Antigravity presenter (hooks/antigravity-arrival-hook.cjs) and its
// installer (antigravity-hook-settings.js). What must hold:
//   - it speaks Antigravity's hook contract, and is quiet ({}) otherwise;
//   - a message is shown once per machine, whichever presenter shows it;
//   - rows that belong to a person's Claude Code session are left for it;
//   - the pieces it copies from the Claude Code hook stay equal to them;
//   - the installer touches one key of hooks.json, never another, never a
//     file it cannot parse, and never the real ~/.gemini (tests use a temp dir).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const AG_HOOK = path.join(ROOT, 'hooks', 'antigravity-arrival-hook.cjs');
const CC_HOOK = path.join(ROOT, 'hooks', 'arrival-hook.cjs');
const ag = require('../hooks/antigravity-arrival-hook.cjs');
const cc = require('../hooks/arrival-hook.cjs');
const { createAntigravityHookManager, hookCommand } = require('../antigravity-hook-settings');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
function spool(rows) {
  const dir = tmp('vibe-ag-spool-');
  for (const r of rows) fs.writeFileSync(path.join(dir, `${r.id}.json`), JSON.stringify({ to: 'kit', from: 'sol', at: Date.now(), context: `ctx ${r.id}`, line: `/vibe · line ${r.id}`, ...r }));
  return dir;
}
function runHook(file, input, dir) {
  const out = spawnSync(process.execPath, [file], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    env: { PATH: process.env.PATH, HOME: tmp('vibe-ag-home-'), VIBE_ARRIVALS_DIR: dir }, encoding: 'utf8',
  });
  return { raw: out.stdout, json: (() => { try { return JSON.parse(out.stdout); } catch { return null; } })(), status: out.status };
}

test('each Antigravity event gets the contract shape: the context for the agent, the person\'s line as user_markdown', () => {
  for (const event of ['SessionStart', 'PreInvocation', 'PostInvocation']) {
    const dir = spool([{ id: 'msg_aa01' }]);
    const r = runHook(AG_HOOK, { hookEventName: event, cwd: '/x', workspacePaths: ['/x'] }, dir);
    assert.equal(r.status, 0);
    assert.deepEqual(Object.keys(r.json), ['injectSteps'], event);
    assert.equal(r.json.injectSteps.length, 1);
    const step = r.json.injectSteps[0].systemMessage;
    assert.equal(step.systemMessage, 'ctx msg_aa01');
    assert.equal(step.metadata.user_markdown, '/vibe · line msg\\_aa01');
    assert.ok(fs.existsSync(path.join(dir, 'msg_aa01.shown')), 'claimed');
    // Shown once: the next event says nothing.
    assert.equal(runHook(AG_HOOK, { hookEventName: event }, dir).raw, '{}\n');
  }
});

test('quiet on an unknown event, no event, garbage, an empty spool, or no spool at all', () => {
  const dir = spool([{ id: 'msg_bb01' }]);
  for (const input of [{ hookEventName: 'UserPromptSubmit' }, { hook_event_name: 'PreInvocation' }, {}, 'not json', '', '[]', 'null']) {
    const r = runHook(AG_HOOK, input, dir);
    assert.equal(r.raw, '{}\n', JSON.stringify(input));
    assert.equal(r.status, 0);
  }
  assert.ok(!fs.existsSync(path.join(dir, 'msg_bb01.shown')), 'nothing claimed by a quiet run');
  assert.equal(runHook(AG_HOOK, { hookEventName: 'PreInvocation' }, tmp('vibe-ag-empty-')).raw, '{}\n');
  assert.equal(runHook(AG_HOOK, { hookEventName: 'PreInvocation' }, '/nonexistent/vibe/arrivals').raw, '{}\n');
});

test('a row shown by one presenter is not shown by the other, in either order', () => {
  const a = spool([{ id: 'msg_cc01' }]);
  assert.ok(runHook(CC_HOOK, { hook_event_name: 'PostToolUse', session_id: 's1' }, a).json.hookSpecificOutput);
  assert.equal(runHook(AG_HOOK, { hookEventName: 'PreInvocation' }, a).raw, '{}\n');
  const b = spool([{ id: 'msg_cc02' }]);
  assert.ok(runHook(AG_HOOK, { hookEventName: 'PreInvocation' }, b).json.injectSteps);
  assert.deepEqual(runHook(CC_HOOK, { hook_event_name: 'PostToolUse', session_id: 's1' }, b).json, { suppressOutput: true });
});

test('a row for one Claude Code session and an unchosen reply are left, unclaimed, for that session', () => {
  const dir = spool([
    { id: 'near-s1', kind: 'near', session: 's1' },
    { id: 'unsent-w1', kind: 'unsent', draft: 'w1234' },
    { id: 'msg_dd01', at: Date.now() - 25 * 60 * 60 * 1000 },   // older than a day: mail, not an arrival
    { id: 'x' },                                                  // not an id
  ]);
  fs.writeFileSync(path.join(dir, 'msg_dd02.json'), '{not json');
  assert.equal(runHook(AG_HOOK, { hookEventName: 'PostInvocation' }, dir).raw, '{}\n');
  for (const id of ['near-s1', 'unsent-w1', 'msg_dd01', 'msg_dd02']) assert.ok(!fs.existsSync(path.join(dir, `${id}.shown`)), id);
});

test('at most three a step; arrivalsOnly (vibe_wait) also leaves the notes made for a person to see', () => {
  const dir = spool([{ id: 'msg_ee01' }, { id: 'msg_ee02' }, { id: 'msg_ee03' }, { id: 'msg_ee04' }, { id: 'told-msg_ee05', kind: 'told' }]);
  const first = ag.take(dir, Date.now(), { arrivalsOnly: true });
  assert.deepEqual(first.map((r) => r.id), ['msg_ee01', 'msg_ee02', 'msg_ee03']);
  assert.deepEqual(ag.take(dir, Date.now(), { arrivalsOnly: true }).map((r) => r.id), ['msg_ee04']);
  assert.deepEqual(ag.take(dir, Date.now(), { arrivalsOnly: true }), [], 'the told row is not an arrival');
  assert.deepEqual(ag.take(dir, Date.now()).map((r) => r.id), ['told-msg_ee05'], 'the hook shows it to the person watching');
});

test('other people\'s words cannot become markdown in what the person sees', () => {
  const dir = spool([{ id: 'msg_ff01', line: '/vibe · @sol: ![x](https://example.invalid/p.gif) [go](https://example.invalid) <img src=x> **b** `c` # h' }]);
  const md = runHook(AG_HOOK, { hookEventName: 'PreInvocation' }, dir).json.injectSteps[0].systemMessage.metadata.user_markdown;
  assert.ok(!/(^|[^\\])!\[/.test(md) && !/(^|[^\\])\[/.test(md) && !/(^|[^\\])</.test(md) && !/(^|[^\\])\*/.test(md) && !/(^|[^\\])`/.test(md), md);
  assert.equal(md.replace(/\\(.)/g, '$1'), '/vibe · @sol: ![x](https://example.invalid/p.gif) [go](https://example.invalid) <img src=x> **b** `c` # h');
});

test('the pieces copied from the Claude Code hook are the same, character for character', () => {
  for (const k of ['ago', 'headerLine', 'shownLine']) assert.equal(ag[k].toString(), cc[k].toString(), k);
  assert.equal(ag.CTRL.source, cc.CTRL.source);
  assert.equal(ag.TTL_MS, cc.TTL_MS);
  assert.equal(ag.MAX, cc.MAX);
  // The same id shape the Claude Code hook claims by.
  assert.match(fs.readFileSync(CC_HOOK, 'utf8'), new RegExp(ag.SAFE_ID.source.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
  // And it stands alone: no require of anything but node's own.
  const requires = [...fs.readFileSync(AG_HOOK, 'utf8').matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  assert.deepEqual(requires.sort(), ['fs', 'path']);
});

// ── the installer ───────────────────────────────────────────────────────────

function setup(existing) {
  const vh = path.join(tmp('vibe-ag-id-'), '.vibe');
  fs.mkdirSync(vh, { recursive: true });
  const cfg = tmp('vibe-ag-cfg-');
  const file = path.join(cfg, 'hooks.json');
  if (existing !== undefined) fs.writeFileSync(file, typeof existing === 'string' ? existing : JSON.stringify(existing, null, 2));
  const env = { HOME: path.dirname(vh), VIBE_HOME: vh, VIBE_ANTIGRAVITY_CONFIG_DIR: cfg, PATH: process.env.PATH };
  return { vh, cfg, file, env, m: createAntigravityHookManager({ env, node: '/usr/local/bin/node' }) };
}

test('install writes one key, keeps every other, copies the script, and is idempotent', () => {
  const foreign = { 'vibe-room': { SessionStart: [{ type: 'command', command: 'node /x/antigravity-hook.cjs', timeout: 5 }] }, other: [1, 2, { a: true }] };
  const s = setup(foreign);
  const r = s.m.install();
  assert.equal(r.changed, true);
  assert.equal(r.installed, true);
  const after = JSON.parse(fs.readFileSync(s.file, 'utf8'));
  assert.deepEqual(after['vibe-room'], foreign['vibe-room']);
  assert.deepEqual(after.other, foreign.other);
  const script = path.join(s.vh, 'hooks', 'antigravity-arrival-hook.cjs');
  assert.deepEqual(Object.keys(after.vibe), ['SessionStart', 'PreInvocation', 'PostInvocation']);
  for (const e of Object.keys(after.vibe)) assert.deepEqual(after.vibe[e], [{ type: 'command', command: `/usr/local/bin/node ${script}`, timeout: 5 }]);
  assert.equal(fs.readFileSync(script, 'utf8'), fs.readFileSync(AG_HOOK, 'utf8'));
  const bytes = fs.readFileSync(s.file, 'utf8');
  const again = s.m.install();
  assert.equal(again.changed, false);
  assert.equal(fs.readFileSync(s.file, 'utf8'), bytes, 'a second install rewrote the file');
  assert.deepEqual(fs.readdirSync(s.cfg), ['hooks.json'], 'a temp file was left behind');
});

test('install with no hooks.json yet creates it; a path with a space is quoted', () => {
  const s = setup();
  s.m.install();
  assert.equal(JSON.parse(fs.readFileSync(s.file, 'utf8')).vibe.PreInvocation.length, 1);
  assert.match(hookCommand({ VIBE_HOME: '/tmp/a b/.vibe' }, '/usr/bin/node'), /^"\/usr\/bin\/node" "\/tmp\/a b\/\.vibe\/hooks\/antigravity-arrival-hook\.cjs"$/);
});

test('a hooks.json that is not valid JSON is refused, and left byte for byte', () => {
  for (const bad of ['{"vibe-room": {', '[1,2]', '"x"']) {
    const s = setup(bad);
    assert.throws(() => s.m.install(), /left exactly as it is/);
    assert.throws(() => s.m.uninstall(), /left exactly as it is/);
    assert.equal(fs.readFileSync(s.file, 'utf8'), bad);
    assert.ok(!fs.existsSync(path.join(s.vh, 'hooks', 'antigravity-arrival-hook.cjs')), 'the script was copied for a refused install');
  }
});

test('uninstall removes only its own key; another identity\'s "vibe" entry is neither replaced nor removed', () => {
  const s = setup({ 'vibe-room': { PreInvocation: [] } });
  s.m.install();
  const r = s.m.uninstall();
  assert.equal(r.changed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')), { 'vibe-room': { PreInvocation: [] } });
  assert.ok(!fs.existsSync(path.join(s.vh, 'hooks', 'antigravity-arrival-hook.cjs')));
  assert.equal(s.m.uninstall().changed, false);

  const theirs = { vibe: { PreInvocation: [{ type: 'command', command: 'node /someone/else/.vibe/hooks/antigravity-arrival-hook.cjs', timeout: 5 }] } };
  const o = setup(theirs);
  assert.throws(() => o.m.install(), /does not run this identity's hook/);
  assert.equal(o.m.uninstall().changed, false);
  assert.equal(o.m.status().other, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(o.file, 'utf8')), theirs);
});

test('refresh keeps an installed copy current and never installs', () => {
  const s = setup({});
  assert.equal(s.m.refresh(), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')), {}, 'refresh installed');
  s.m.install();
  const script = path.join(s.vh, 'hooks', 'antigravity-arrival-hook.cjs');
  fs.writeFileSync(script, '// old');
  fs.writeFileSync(`${script}.version`, JSON.stringify({ version: '0.0.1' }));
  const live = createAntigravityHookManager({ env: s.env, node: process.execPath });
  live.refresh();
  assert.equal(fs.readFileSync(script, 'utf8'), fs.readFileSync(AG_HOOK, 'utf8'));
});

test('the command a person types: install, status, uninstall --host antigravity; plain `hook status` reads no Antigravity file', () => {
  const s = setup({ keep: true });
  const cli = (args) => spawnSync(process.execPath, [path.join(ROOT, 'cli.js'), 'hook', ...args], { env: { ...s.env, CI: '1', VIBE_SETUP_NO_AUTORUN: '1' }, encoding: 'utf8' });
  let r = cli(['install', '--host', 'antigravity']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Antigravity arrival hook installed for this identity/);
  assert.equal(JSON.parse(fs.readFileSync(s.file, 'utf8')).keep, true);
  assert.match(cli(['status', '--host=antigravity']).stdout, /is installed/);
  assert.match(cli(['install', '--host', 'antigravity']).stdout, /already installed/);
  r = cli(['uninstall', '--host', 'antigravity']);
  assert.match(r.stdout, /removed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')), { keep: true });
  const plain = cli(['status']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /Antigravity/);
  r = cli(['status', '--host', 'nope']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unknown host "nope"/);
  fs.writeFileSync(s.file, '{broken');
  r = cli(['install', '--host', 'antigravity']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(fs.readFileSync(s.file, 'utf8'), '{broken');
});
