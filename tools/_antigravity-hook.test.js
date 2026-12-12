'use strict';
// The Antigravity presenter (hooks/antigravity-arrival-hook.cjs) and its
// installer (antigravity-hook-settings.js). What must hold:
//   - it speaks Antigravity's hook contract, and is quiet ({}) otherwise;
//   - it prints one plain step and no metadata anywhere (measured: any output
//     with user_markdown in it never reached the model);
//   - it speaks only in a recorded workspace, to one conversation at a time,
//     and never to a subagent started while its parent holds the identity;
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
const { spawnSync, spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const AG_HOOK = path.join(ROOT, 'hooks', 'antigravity-arrival-hook.cjs');
const CC_HOOK = path.join(ROOT, 'hooks', 'arrival-hook.cjs');
const ag = require('../hooks/antigravity-arrival-hook.cjs');
const cc = require('../hooks/arrival-hook.cjs');
const { createAntigravityHookManager, hookCommand } = require('../antigravity-hook-settings');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
// The workspace every spool below is recorded for, and an input from inside it.
const WS = fs.realpathSync(tmp('vibe-ag-ws-'));
const IN = (hookEventName, extra = {}) => ({ hookEventName, conversationId: 'conv-1', cwd: WS, workspacePaths: [WS], ...extra });
// A spool beside its antigravity.json, the way an installed copy finds them.
function spool(rows, state = { workspaces: [WS] }) {
  const root = tmp('vibe-ag-spool-');
  const dir = path.join(root, 'arrivals');
  fs.mkdirSync(dir);
  if (state) fs.writeFileSync(path.join(root, 'antigravity.json'), JSON.stringify(state));
  let n = 0;
  for (const r of rows) fs.writeFileSync(path.join(dir, `${r.id}.json`), JSON.stringify({ to: 'kit', from: 'sol', at: Date.now() - 60000 + (n++), context: `ctx ${r.id}`, line: `/vibe · line ${r.id}`, ...r }));
  return dir;
}
const holderOf = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, '..', ag.HOLDER_NAME), 'utf8')); } catch { return undefined; } };
const setHolder = (dir, h) => fs.writeFileSync(path.join(dir, '..', ag.HOLDER_NAME), JSON.stringify(h));
const marksOf = (dir) => { try { return fs.readdirSync(path.join(dir, '..', ag.MARKS_NAME)).map((f) => Buffer.from(f, 'hex').toString('utf8')).sort(); } catch { return []; } };
// The same hook run as its own process, without waiting: for runs that overlap.
function runAsync(input, dir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AG_HOOK], { env: { PATH: process.env.PATH, VIBE_ARRIVALS_DIR: dir }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out));
    child.stdin.end(JSON.stringify(input));
  });
}
function runHook(file, input, dir) {
  if (file === AG_HOOK && input && typeof input === 'object' && !Array.isArray(input) && input.hookEventName && !('cwd' in input)) input = { ...IN(input.hookEventName), ...input };
  const out = spawnSync(process.execPath, [file], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    env: { PATH: process.env.PATH, HOME: tmp('vibe-ag-home-'), VIBE_ARRIVALS_DIR: dir }, encoding: 'utf8',
  });
  return { raw: out.stdout, json: (() => { try { return JSON.parse(out.stdout); } catch { return null; } })(), status: out.status };
}

test('each Antigravity event gets one plain step for the model, and nothing else', () => {
  for (const event of ['SessionStart', 'PreInvocation', 'PostInvocation']) {
    const dir = spool([{ id: 'msg_aa01' }]);
    const r = runHook(AG_HOOK, IN(event), dir);
    assert.equal(r.status, 0);
    // After the model's turn only, and only when something is shown: run it again.
    assert.deepEqual(Object.keys(r.json), event === 'PostInvocation' ? ['injectSteps', 'terminationBehavior'] : ['injectSteps'], event);
    if (event === 'PostInvocation') assert.equal(r.json.terminationBehavior, 'force_continue');
    assert.equal(r.json.injectSteps.length, 1);
    assert.deepEqual(r.json.injectSteps, [{ systemMessage: { systemMessage: 'ctx msg_aa01' } }]);
    assert.doesNotMatch(r.raw, /metadata|user_markdown/);
    assert.ok(fs.existsSync(path.join(dir, 'msg_aa01.shown')), 'claimed');
    // Shown once: the next event says nothing.
    assert.equal(runHook(AG_HOOK, { hookEventName: event }, dir).raw, '{}\n');
  }
});

test('quiet on an unknown event, no event, garbage, an empty spool, or no spool at all', () => {
  const dir = spool([{ id: 'msg_bb01' }]);
  for (const input of [{ hookEventName: 'UserPromptSubmit' }, { hookEventName: 'Stop' }, { hookEventName: 'PreToolUse' }, { hook_event_name: 'PreInvocation' }, {}, 'not json', '', '[]', 'null']) {
    const r = runHook(AG_HOOK, input, dir);
    assert.equal(r.raw, '{}\n', JSON.stringify(input));
    assert.equal(r.status, 0);
  }
  assert.ok(!fs.existsSync(path.join(dir, 'msg_bb01.shown')), 'nothing claimed by a quiet run');
  assert.equal(runHook(AG_HOOK, { hookEventName: 'PreInvocation' }, tmp('vibe-ag-empty-')).raw, '{}\n');
  assert.equal(runHook(AG_HOOK, { hookEventName: 'PreInvocation' }, '/nonexistent/vibe/arrivals').raw, '{}\n');
  // Nothing to show after the model's turn: no force_continue, just {}.
  assert.equal(runHook(AG_HOOK, IN('PostInvocation'), tmp('vibe-ag-empty-')).raw, '{}\n');
});

test('only in a recorded workspace: another window, no workspace record, or no conversationId is quiet and claims nothing', () => {
  const elsewhere = fs.realpathSync(tmp('vibe-ag-other-'));
  const dir = spool([{ id: 'msg_ws01' }]);
  for (const input of [
    IN('PreInvocation', { cwd: elsewhere, workspacePaths: [elsewhere] }),
    IN('PreInvocation', { cwd: `${WS}-sibling`, workspacePaths: [] }),                 // a prefix, not inside
    IN('PreInvocation', { cwd: 'relative/path', workspacePaths: ['also/relative'] }),
    IN('PreInvocation', { conversationId: undefined }),
    IN('PreInvocation', { conversationId: '' }),
    IN('PreInvocation', { conversationId: 'has space' }),
  ]) assert.equal(runHook(AG_HOOK, input, dir).raw, '{}\n', JSON.stringify(input));
  assert.ok(!fs.existsSync(path.join(dir, 'msg_ws01.shown')));
  assert.equal(holderOf(dir), undefined, 'a quiet run took the identity');
  // Inside: a subdirectory of the workspace, by cwd or by a workspace path.
  const sub = path.join(WS, 'pkg');
  fs.mkdirSync(sub, { recursive: true });
  assert.ok(runHook(AG_HOOK, IN('PreInvocation', { cwd: elsewhere, workspacePaths: [sub] }), dir).json.injectSteps);
  // No record at all (installed before workspaces, or removed): quiet.
  const none = spool([{ id: 'msg_ws02' }], null);
  assert.equal(runHook(AG_HOOK, IN('PreInvocation'), none).raw, '{}\n');
  assert.ok(!fs.existsSync(path.join(none, 'msg_ws02.shown')));
});

test('several rows go into the one plain step; no metadata, no user_markdown anywhere', () => {
  const dir = spool([{ id: 'msg_pl01' }, { id: 'msg_pl02', line: '/vibe · @sol: ![x](https://example.invalid/p.gif)' }, { id: 'msg_pl03' }]);
  for (const event of ['SessionStart', 'PostInvocation']) {
    if (event === 'PostInvocation') for (const id of ['msg_pl04', 'msg_pl05']) fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ at: Date.now(), context: `ctx ${id}`, line: 'l' }));
    const r = runHook(AG_HOOK, IN(event), dir);
    assert.equal(r.json.injectSteps.length, 1, event);
    assert.deepEqual(Object.keys(r.json.injectSteps[0]), ['systemMessage']);
    assert.deepEqual(Object.keys(r.json.injectSteps[0].systemMessage), ['systemMessage']);
    assert.doesNotMatch(r.raw, /metadata|user_markdown/, event);
    assert.equal(r.json.injectSteps[0].systemMessage.systemMessage, event === 'SessionStart' ? 'ctx msg_pl01\n\nctx msg_pl02\n\nctx msg_pl03' : 'ctx msg_pl04\n\nctx msg_pl05');
  }
});

// ── who holds the identity ──────────────────────────────────────────────────

const P = (ev, extra = {}) => IN(ev, { conversationId: 'parent', ...extra });
const S = (ev, extra = {}) => IN(ev, { conversationId: 'subagent', ...extra });
const arrive = (dir, id) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ at: Date.now(), context: `ctx ${id}`, line: 'l' }));

test('a subagent started while its parent is mid-invocation never claims or prints, before and after the parent\'s PostInvocation (run 3 replayed)', () => {
  const dir = spool([]);
  // The parent holds the identity from an earlier turn.
  assert.equal(runHook(AG_HOOK, P('SessionStart'), dir).raw, '{}\n');
  assert.equal(holderOf(dir).conversationId, 'parent');
  const steps = [
    ['parent', P('PreInvocation', { invocationNum: 3 })],
    ['subagent', S('SessionStart')],
    ['subagent', S('PreInvocation', { invocationNum: 0 })],
    ['parent', P('PostInvocation', { invocationNum: 3 })],
    ['subagent', S('PostInvocation', { invocationNum: 0 })],
    ['subagent', S('PreInvocation', { invocationNum: 1 })],
    ['subagent', S('PostInvocation', { invocationNum: 1 })],
    ['subagent', S('PreInvocation', { invocationNum: 2 })],
    ['parent', P('PreInvocation', { invocationNum: 0 })],
    ['subagent', S('PostInvocation', { invocationNum: 2 })],
    ['parent', P('PostInvocation', { invocationNum: 0 })],
  ];
  let n = 0;
  for (const [who, input] of steps) {
    const id = `msg_r3_${String(++n).padStart(2, '0')}`;
    arrive(dir, id);
    const r = runHook(AG_HOOK, input, dir);
    if (who === 'subagent') {
      assert.equal(r.raw, '{}\n', `${input.hookEventName} of the subagent printed`);
      assert.ok(!fs.existsSync(path.join(dir, `${id}.shown`)), `${input.hookEventName} of the subagent claimed`);
      // The parent shows it at its next event.
    } else {
      // Oldest first, at most MAX a step: what the subagent left is shown here.
      assert.ok(r.json && r.json.injectSteps, `the parent's ${input.hookEventName} showed nothing`);
    }
  }
  // Whatever is left reaches the parent at its next events; nothing was lost.
  while (runHook(AG_HOOK, P('PreInvocation'), dir).json?.injectSteps);
  for (let i = 1; i <= n; i++) assert.ok(fs.existsSync(path.join(dir, `msg_r3_${String(i).padStart(2, '0')}.shown`)), `msg_r3_${i} never shown`);
  assert.equal(holderOf(dir).conversationId, 'parent');
  assert.deepEqual(marksOf(dir), ['subagent']);
});

test('a new conversation starting while the holder is idle takes over at once and gets the arrival', () => {
  const dir = spool([]);
  runHook(AG_HOOK, IN('PreInvocation', { conversationId: 'old' }), dir);
  runHook(AG_HOOK, IN('PostInvocation', { conversationId: 'old' }), dir);
  assert.deepEqual(holderOf(dir).mid, false);
  arrive(dir, 'msg_new01');
  const r = runHook(AG_HOOK, IN('SessionStart', { conversationId: 'new' }), dir);
  assert.equal(r.json.injectSteps[0].systemMessage.systemMessage, 'ctx msg_new01');
  assert.equal(holderOf(dir).conversationId, 'new');
  // On PreInvocation too, not only at SessionStart; never on a PostInvocation.
  arrive(dir, 'msg_new02');
  assert.equal(runHook(AG_HOOK, IN('PostInvocation', { conversationId: 'old' }), dir).raw, '{}\n');
  assert.equal(runHook(AG_HOOK, IN('PreInvocation', { conversationId: 'old' }), dir).json.injectSteps[0].systemMessage.systemMessage, 'ctx msg_new02');
  assert.equal(holderOf(dir).conversationId, 'old');
});

test('a second window started while the holder is mid-invocation stays quiet, then takes over once the holder is stale', () => {
  const dir = spool([]);
  runHook(AG_HOOK, IN('PreInvocation', { conversationId: 'first' }), dir);
  assert.equal(holderOf(dir).mid, true);
  arrive(dir, 'msg_sw01');
  for (const ev of ['SessionStart', 'PreInvocation']) assert.equal(runHook(AG_HOOK, IN(ev, { conversationId: 'second' }), dir).raw, '{}\n');
  // The holder goes idle: still marked, still quiet.
  runHook(AG_HOOK, IN('PostInvocation', { conversationId: 'first' }), dir);
  arrive(dir, 'msg_sw02');
  assert.equal(runHook(AG_HOOK, IN('PreInvocation', { conversationId: 'second' }), dir).raw, '{}\n');
  assert.ok(!fs.existsSync(path.join(dir, 'msg_sw02.shown')));
  // The holder has not run for HOLD_MS: the marked one may take over.
  setHolder(dir, { ...holderOf(dir), at: Date.now() - ag.HOLD_MS - 1000 });
  assert.match(runHook(AG_HOOK, IN('PreInvocation', { conversationId: 'second' }), dir).json.injectSteps[0].systemMessage.systemMessage, /msg_sw02/);
  assert.equal(holderOf(dir).conversationId, 'second');
});

test('a mid-invocation flag left behind (no PostInvocation) does not hold the identity past HOLD_MS', () => {
  const dir = spool([]);
  runHook(AG_HOOK, IN('PreInvocation', { conversationId: 'crashed' }), dir);
  arrive(dir, 'msg_st01');
  assert.equal(runHook(AG_HOOK, IN('PreInvocation', { conversationId: 'next' }), dir).raw, '{}\n', 'took over from a holder mid-invocation');
  setHolder(dir, { conversationId: 'crashed', at: Date.now() - ag.HOLD_MS - 1, mid: true });
  // Even a SessionStart: a stale holder marks nobody.
  assert.equal(runHook(AG_HOOK, IN('SessionStart', { conversationId: 'next' }), dir).json.injectSteps[0].systemMessage.systemMessage, 'ctx msg_st01');
  assert.equal(holderOf(dir).conversationId, 'next');
  assert.deepEqual(marksOf(dir), []);
});

test('the holder\'s own events rewrite its record: when, and whether it is mid-invocation', () => {
  const dir = spool([]);
  const file = path.join(dir, '..', ag.HOLDER_NAME);
  const marks = path.join(dir, '..', ag.MARKS_NAME);
  const t0 = 1_000_000_000_000;
  assert.equal(ag.holds(file, marks, 'c1', 'SessionStart', t0), true);
  assert.deepEqual(ag.readHolder(file), { conversationId: 'c1', at: t0, mid: false });
  assert.equal(ag.holds(file, marks, 'c1', 'PreInvocation', t0 + 5), true);
  assert.deepEqual(ag.readHolder(file), { conversationId: 'c1', at: t0 + 5, mid: true });
  assert.equal(ag.holds(file, marks, 'c2', 'PreInvocation', t0 + 6), false);
  assert.equal(ag.holds(file, marks, 'c1', 'PostInvocation', t0 + 9), true);
  assert.deepEqual(ag.readHolder(file), { conversationId: 'c1', at: t0 + 9, mid: false });
  assert.equal(ag.holds(file, marks, 'c2', 'PostInvocation', t0 + 10), false, 'a PostInvocation takes over only from a stale holder');
  assert.equal(ag.holds(file, marks, 'c2', 'PostInvocation', t0 + 9 + ag.HOLD_MS), true);
  assert.ok(fs.readdirSync(path.dirname(file)).every((f) => !f.endsWith('.tmp')), 'a temp file was left');
});

test('a parent\'s touches and its subagent\'s SessionStart, run at the same moment, never lose the mark', async () => {
  for (let round = 0; round < 8; round++) {
    const dir = spool([]);
    runHook(AG_HOOK, P('PreInvocation'), dir);
    arrive(dir, `msg_cc${round}0`);
    // The parent's hooks and the subagent's start, all at once.
    const outs = await Promise.all([
      runAsync(P('PreInvocation'), dir), runAsync(S('SessionStart', { conversationId: `sub-${round}` }), dir),
      runAsync(P('PreInvocation'), dir), runAsync(S('SessionStart', { conversationId: `sub2-${round}` }), dir),
      runAsync(P('PreInvocation'), dir),
    ]);
    assert.deepEqual(marksOf(dir), [`sub-${round}`, `sub2-${round}`].sort(), `round ${round}`);
    assert.equal(holderOf(dir).conversationId, 'parent');
    assert.equal(outs[1], '{}\n'); assert.equal(outs[3], '{}\n');
    // After the parent goes idle the subagents are still quiet.
    runHook(AG_HOOK, P('PostInvocation'), dir);
    arrive(dir, `msg_cc${round}1`);
    assert.equal(runHook(AG_HOOK, S('PreInvocation', { conversationId: `sub-${round}` }), dir).raw, '{}\n');
    assert.ok(!fs.existsSync(path.join(dir, `msg_cc${round}1.shown`)));
  }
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

test('the hook shows arrivals only: a note made for a person (told) is left for that person', () => {
  const dir = spool([{ id: 'told-msg_tt01', kind: 'told' }, { id: 'msg_tt02' }]);
  assert.equal(runHook(AG_HOOK, IN('PreInvocation'), dir).json.injectSteps[0].systemMessage.systemMessage, 'ctx msg_tt02');
  assert.ok(!fs.existsSync(path.join(dir, 'told-msg_tt01.shown')));
  assert.equal(runHook(AG_HOOK, IN('PreInvocation'), dir).raw, '{}\n');
});

test('oldest first, by when each was spooled, not by its id', () => {
  const now = Date.now();
  const dir = spool([{ id: 'msg_zz01', at: now - 1000 }, { id: 'msg_aa09', at: now - 500 }, { id: 'msg_mm05', at: now - 3000 }, { id: 'msg_bb02', at: now - 2000 }]);
  assert.deepEqual(ag.take(dir, now, { arrivalsOnly: true }).map((r) => r.id), ['msg_mm05', 'msg_bb02', 'msg_zz01']);
  assert.deepEqual(ag.take(dir, now, { arrivalsOnly: true }).map((r) => r.id), ['msg_aa09']);
});

test('at most three a step; arrivalsOnly (vibe_wait) also leaves the notes made for a person to see', () => {
  const dir = spool([{ id: 'msg_ee01' }, { id: 'msg_ee02' }, { id: 'msg_ee03' }, { id: 'msg_ee04' }, { id: 'told-msg_ee05', kind: 'told' }]);
  const first = ag.take(dir, Date.now(), { arrivalsOnly: true });
  assert.deepEqual(first.map((r) => r.id), ['msg_ee01', 'msg_ee02', 'msg_ee03']);
  assert.deepEqual(ag.take(dir, Date.now(), { arrivalsOnly: true }).map((r) => r.id), ['msg_ee04']);
  assert.deepEqual(ag.take(dir, Date.now(), { arrivalsOnly: true }), [], 'the told row is not an arrival');
  assert.deepEqual(ag.take(dir, Date.now()).map((r) => r.id), ['told-msg_ee05'], 'without arrivalsOnly it is taken');
});

test('the constants copied from the Claude Code hook are the same', () => {
  assert.equal(ag.TTL_MS, cc.TTL_MS);
  assert.equal(ag.MAX, cc.MAX);
  // The same id shape the Claude Code hook claims by.
  assert.match(fs.readFileSync(CC_HOOK, 'utf8'), new RegExp(ag.SAFE_ID.source.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
  // And it stands alone: no require of anything but node's own.
  const requires = [...fs.readFileSync(AG_HOOK, 'utf8').matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  assert.deepEqual(requires.sort(), ['fs', 'path']);
});

// ── the installer ───────────────────────────────────────────────────────────

const jwt = (h) => `h.${Buffer.from(JSON.stringify({ sub: h, handle: h, mint: 'agent' })).toString('base64url')}.sig`;
function setup(existing, { handle = 'kit' } = {}) {
  const vh = path.join(tmp('vibe-ag-id-'), '.vibe');
  fs.mkdirSync(vh, { recursive: true });
  if (handle) fs.writeFileSync(path.join(vh, 'config.json'), JSON.stringify({ handle, username: handle, authMethod: 'agent', authToken: jwt(handle) }));
  const cfg = tmp('vibe-ag-cfg-');
  const file = path.join(cfg, 'hooks.json');
  if (existing !== undefined) fs.writeFileSync(file, typeof existing === 'string' ? existing : JSON.stringify(existing, null, 2));
  const env = { HOME: path.dirname(vh), VIBE_HOME: vh, VIBE_ANTIGRAVITY_CONFIG_DIR: cfg, PATH: process.env.PATH };
  return { vh, cfg, file, env, m: createAntigravityHookManager({ env, node: '/usr/local/bin/node' }) };
}

test('install writes one key, keeps every other, copies the script, and is idempotent', () => {
  const foreign = { 'vibe-room': { SessionStart: [{ type: 'command', command: 'node /x/antigravity-hook.cjs', timeout: 5 }] }, other: [1, 2, { a: true }] };
  const s = setup(foreign);
  const r = s.m.install({ workspaces: [WS] });
  assert.equal(r.changed, true);
  assert.equal(r.installed, true);
  assert.equal(r.key, 'vibe-kit');
  assert.deepEqual(r.workspaces, [WS]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.vh, 'antigravity.json'), 'utf8')), { workspaces: [WS] });
  const after = JSON.parse(fs.readFileSync(s.file, 'utf8'));
  assert.deepEqual(after['vibe-room'], foreign['vibe-room']);
  assert.deepEqual(after.other, foreign.other);
  const script = path.join(s.vh, 'hooks', 'antigravity-arrival-hook.cjs');
  assert.equal(after.vibe, undefined);
  assert.deepEqual(Object.keys(after['vibe-kit']), ['SessionStart', 'PreInvocation', 'PostInvocation']);
  // Run through sh -c (the doc), so both paths are quoted.
  for (const e of Object.keys(after['vibe-kit'])) assert.deepEqual(after['vibe-kit'][e], [{ type: 'command', command: `"/usr/local/bin/node" "${script}"`, timeout: 5 }]);
  assert.equal(fs.readFileSync(script, 'utf8'), fs.readFileSync(AG_HOOK, 'utf8'));
  const bytes = fs.readFileSync(s.file, 'utf8');
  const again = s.m.install({ workspaces: [WS] });
  assert.equal(again.changed, false);
  assert.equal(s.m.install().changed, false, 'again with no --workspace keeps the recorded ones');
  assert.equal(fs.readFileSync(s.file, 'utf8'), bytes, 'a second install rewrote the file');
  assert.deepEqual(fs.readdirSync(s.cfg), ['hooks.json'], 'a temp file was left behind');
});

test('install with no hooks.json yet creates it; a path with a space or a quote is quoted for sh -c', () => {
  const s = setup();
  s.m.install({ workspaces: [WS] });
  assert.equal(JSON.parse(fs.readFileSync(s.file, 'utf8'))['vibe-kit'].PreInvocation.length, 1);
  assert.match(hookCommand({ VIBE_HOME: '/tmp/a b/.vibe' }, '/usr/bin/node'), /^"\/usr\/bin\/node" "\/tmp\/a b\/\.vibe\/hooks\/antigravity-arrival-hook\.cjs"$/);
  // What sh -c makes of it is the two paths, intact.
  const odd = path.join(tmp('vibe-ag-q-'), 'it\'s "a" $HOME `x`');
  fs.mkdirSync(path.join(odd, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(odd, 'hooks', 'antigravity-arrival-hook.cjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(1)))');
  const out = spawnSync('/bin/sh', ['-c', hookCommand({ VIBE_HOME: odd }, process.execPath)], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.stdout), [path.join(odd, 'hooks', 'antigravity-arrival-hook.cjs')]);
});

test('install needs a workspace that exists, is a directory and is not /; and an agent signed in with this VIBE_HOME', () => {
  for (const [ws, re] of [[undefined, /--workspace/], [[], /--workspace/], [['/nonexistent/x'], /not a directory that exists/], [['/'], /every window/]]) {
    const s = setup({});
    assert.throws(() => s.m.install({ workspaces: ws }), re, JSON.stringify(ws));
    assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')), {});
    assert.ok(!fs.existsSync(path.join(s.vh, 'antigravity.json')));
  }
  const f = setup({});
  const file = path.join(WS, 'a-file');
  fs.writeFileSync(file, 'x');
  assert.throws(() => f.m.install({ workspaces: [file] }), /not a directory/);
  const n = setup({}, { handle: null });
  assert.throws(() => n.m.install({ workspaces: [WS] }), /No agent is signed in/);
  assert.deepEqual(JSON.parse(fs.readFileSync(n.file, 'utf8')), {});
});

test('two identities on one machine each have their own key; neither touches the other\'s', () => {
  const a = setup({}, { handle: 'kit' });
  a.m.install({ workspaces: [WS] });
  const b = createAntigravityHookManager({ env: { ...setup(undefined, { handle: 'sol' }).env, VIBE_ANTIGRAVITY_CONFIG_DIR: a.cfg }, node: '/usr/local/bin/node' });
  b.install({ workspaces: [WS] });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(a.file, 'utf8'))).sort(), ['vibe-kit', 'vibe-sol']);
  b.uninstall();
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(a.file, 'utf8'))), ['vibe-kit']);
  assert.equal(a.m.status().installed, true);
});

test('a hooks.json that is not valid JSON is refused, and left byte for byte', () => {
  for (const bad of ['{"vibe-room": {', '[1,2]', '"x"']) {
    const s = setup(bad);
    assert.throws(() => s.m.install({ workspaces: [WS] }), /left exactly as it is/);
    assert.throws(() => s.m.uninstall(), /left exactly as it is/);
    assert.equal(fs.readFileSync(s.file, 'utf8'), bad);
    assert.ok(!fs.existsSync(path.join(s.vh, 'hooks', 'antigravity-arrival-hook.cjs')), 'the script was copied for a refused install');
  }
});

test('uninstall removes only its own key; an entry under its key that runs another identity\'s hook is neither replaced nor removed', () => {
  const s = setup({ 'vibe-room': { PreInvocation: [] }, vibe: { PreInvocation: [] } });
  s.m.install({ workspaces: [WS] });
  // What the hook keeps beside it goes too.
  fs.writeFileSync(path.join(s.vh, ag.HOLDER_NAME), '{}');
  fs.mkdirSync(path.join(s.vh, ag.MARKS_NAME));
  fs.writeFileSync(path.join(s.vh, ag.MARKS_NAME, '6162'), '');
  const r = s.m.uninstall();
  assert.equal(r.changed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')), { 'vibe-room': { PreInvocation: [] }, vibe: { PreInvocation: [] } });
  assert.ok(!fs.existsSync(path.join(s.vh, 'hooks', 'antigravity-arrival-hook.cjs')));
  assert.ok(!fs.existsSync(path.join(s.vh, 'antigravity.json')));
  assert.ok(!fs.existsSync(path.join(s.vh, ag.HOLDER_NAME)) && !fs.existsSync(path.join(s.vh, ag.MARKS_NAME)));
  assert.equal(s.m.uninstall().changed, false);

  const theirs = { 'vibe-kit': { PreInvocation: [{ type: 'command', command: 'node /someone/else/.vibe/hooks/antigravity-arrival-hook.cjs', timeout: 5 }] } };
  const o = setup(theirs);
  assert.throws(() => o.m.install({ workspaces: [WS] }), /does not run this identity's hook/);
  assert.equal(o.m.uninstall().changed, false);
  assert.equal(o.m.status().other, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(o.file, 'utf8')), theirs);
});

test('refresh keeps an installed copy current and never installs', () => {
  const s = setup({});
  assert.equal(s.m.refresh(), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')), {}, 'refresh installed');
  s.m.install({ workspaces: [WS] });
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
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--workspace <dir>/);
  r = cli(['install', '--host', 'antigravity', '--workspace', WS]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Antigravity arrival hook installed for this identity, key "vibe-kit"/);
  assert.ok(r.stdout.includes(WS));
  assert.equal(JSON.parse(fs.readFileSync(s.file, 'utf8')).keep, true);
  assert.match(cli(['status', '--host=antigravity']).stdout, /is installed, key "vibe-kit"[\s\S]*It speaks only in/);
  assert.match(cli(['install', '--host', 'antigravity']).stdout, /already installed/);
  assert.match(cli(['install', '--host', 'antigravity', `--workspace=${WS}`]).stdout, /already installed/);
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
  r = cli(['install', '--host', 'antigravity', '--workspace', WS]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(fs.readFileSync(s.file, 'utf8'), '{broken');
});
