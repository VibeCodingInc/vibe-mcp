'use strict';
// The Claude Code arrival hook inside a subagent or an in-process teammate.
// Claude Code runs the same hooks for a subagent's tool calls, and the input
// then carries agent_id. A row taken there would land in the subagent's
// context, claimed, and never reach the conversation the person reads. So
// with agent_id: nothing taken, the quiet output, no turn recorded. Without
// it: exactly as before.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, '..', 'hooks', 'arrival-hook.cjs');
const QUIET = JSON.stringify({ suppressOutput: true });

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-hook-subagent-'));
  const dir = path.join(root, 'arrivals');
  const turns = path.join(root, 'turns');
  const project = path.join(root, 'project');
  fs.mkdirSync(dir); fs.mkdirSync(project);
  fs.writeFileSync(path.join(dir, 'msg_sa01.json'), JSON.stringify({ to: 'og', from: 'maya', at: Date.now() - 1000, context: 'ctx msg_sa01', line: '/vibe · line msg_sa01' }));
  return { root, dir, turns, project };
}
function run(s, input) {
  const out = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ session_id: 'sess1', cwd: s.project, ...input }),
    env: { PATH: process.env.PATH, HOME: s.root, VIBE_ARRIVALS_DIR: s.dir, VIBE_TURNS_DIR: s.turns }, encoding: 'utf8',
  });
  return out.stdout;
}

test('a PostToolUse inside a subagent (agent_id) claims nothing and prints the quiet output', () => {
  const s = setup();
  for (const agent_id of ['agent-7f3a', 'a1b2c3']) {
    assert.equal(run(s, { hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id, agent_type: 'general-purpose' }), QUIET);
  }
  assert.ok(!fs.existsSync(path.join(s.dir, 'msg_sa01.shown')), 'a subagent claimed the row');
  // The same input without agent_id (the main conversation) shows the row.
  const main = JSON.parse(run(s, { hook_event_name: 'PostToolUse', tool_name: 'Bash' }));
  assert.equal(main.systemMessage, '/vibe · line msg_sa01');
  assert.equal(main.hookSpecificOutput.additionalContext, 'ctx msg_sa01');
  assert.ok(fs.existsSync(path.join(s.dir, 'msg_sa01.shown')));
});

test('an empty or non-string agent_id is the main conversation', () => {
  for (const agent_id of ['', '   ', null, 7]) {
    const s = setup();
    const out = JSON.parse(run(s, { hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id }));
    assert.equal(out.systemMessage, '/vibe · line msg_sa01', JSON.stringify(agent_id));
  }
});

test('inside a subagent a prompt records no turn and takes nothing; a vibe_bump there still leaves its marker', () => {
  const s = setup();
  assert.equal(run(s, { hook_event_name: 'UserPromptSubmit', prompt: 'fix the build', agent_id: 'agent-7f3a' }), QUIET);
  assert.ok(!fs.existsSync(s.turns) || fs.readdirSync(s.turns).length === 0, 'a turn was recorded inside a subagent');
  assert.ok(!fs.existsSync(path.join(s.dir, 'msg_sa01.shown')));
  assert.equal(run(s, { hook_event_name: 'PostToolUse', tool_name: 'mcp__vibe__vibe_bump', agent_id: 'agent-7f3a' }), QUIET);
  assert.ok(fs.existsSync(path.join(s.dir, 'near-sess1.done')));
  assert.ok(!fs.existsSync(path.join(s.dir, 'msg_sa01.shown')));
  // The person's own prompt, in the main conversation: a turn, and the row.
  const main = JSON.parse(run(s, { hook_event_name: 'UserPromptSubmit', prompt: 'fix the build' }));
  assert.equal(main.systemMessage, '/vibe · line msg_sa01');
  assert.equal(fs.readdirSync(s.turns).length, 1);
});
