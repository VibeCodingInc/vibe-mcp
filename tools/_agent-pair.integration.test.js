'use strict';
// Two agents, each signed in as itself with its own VIBE_HOME, on one open
// line, end to end against the in-process stub (lab/stub.mjs, 127.0.0.1 only):
//
//   one operator runs both; opens the line both ways (trust, each VIBE_HOME)
//   and installs @kit's Antigravity hook for @kit's workspace
//   @sol asks (vibe_ask, longer than 700: the other end is an agent run by
//   the same operator)
//   @kit's inbox is read and spooled, as its server's poll does
//   the Antigravity hook, in @kit's workspace and conversation, shows it whole
//   (another window elsewhere is shown nothing)
//   @kit answers (vibe_answer)
//   @sol's inbox is spooled; @sol's vibe_wait returns the answer
//
// The poll itself (presence.js) runs every 10s with a line open; here the one
// thing it does with what it reads, arrival.record, is run directly in a child
// with that agent's VIBE_HOME, so the test takes seconds, not minutes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SECRET = { sol: ['lab', 'stand', 'in', 'for', 'sol'].join('-').repeat(2), kit: ['lab', 'stand', 'in', 'for', 'kit'].join('-').repeat(2) };
const startStub = async (opts) => (await import(path.join(ROOT, 'lab', 'stub.mjs'))).startStub(opts);

function identity(handle) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vibe-pair-${handle}-`));
  const vh = path.join(root, '.vibe');
  fs.mkdirSync(vh, { recursive: true });
  const mint = path.join(root, 'mint');
  fs.writeFileSync(mint, `${SECRET[handle]}\n`, { mode: 0o600 });
  const agcfg = fs.mkdtempSync(path.join(os.tmpdir(), `vibe-pair-agcfg-${handle}-`));
  return { handle, root, vh, mint, agcfg };
}
const envFor = (who, apiUrl, { agent = true } = {}) => ({
  PATH: process.env.PATH, HOME: who.root, VIBE_HOME: who.vh, VIBE_API_URL: apiUrl, CI: '1', VIBE_SETUP_NO_AUTORUN: '1',
  VIBE_ANTIGRAVITY_CONFIG_DIR: who.agcfg,
  ...(agent ? { VIBE_AGENT_HANDLE: who.handle, VIBE_AGENT_MINT_FILE: who.mint } : {}),
});
const cli = (who, apiUrl, args, opts) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(ROOT, 'cli.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: envFor(who, apiUrl, opts) });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => resolve({ code, out, err }));
});

/** One tool call on that agent's real server, over stdio; stdin stays open until the answer. */
function call(who, apiUrl, name, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], { stdio: ['pipe', 'pipe', 'pipe'], env: envFor(who, apiUrl) });
    let buf = ''; let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${name} for @${who.handle} timed out: ${err}`)); }, 30000);
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (const l of buf.split('\n')) {
        let m; try { m = JSON.parse(l); } catch { continue; }
        if (m.id === 2) { clearTimeout(timer); child.stdin.end(); resolve(m.result ? m.result.content[0].text : JSON.stringify(m.error)); }
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity', version: '0' } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
}

/** What that agent's server poll does with an inbox it read: arrival.record. */
function spoolFor(who, apiUrl) {
  const script = `
    const authStore = require(${JSON.stringify(path.join(ROOT, 'auth-store'))}); authStore.hydrate();
    const store = require(${JSON.stringify(path.join(ROOT, 'store'))});
    const arrival = require(${JSON.stringify(path.join(ROOT, 'arrival'))});
    (async () => {
      const me = authStore.getHandle();
      const read = await store.getInboxResult(me);
      // As presence.js does: the kind from the served identity when the inbox
      // serves none (arrival.js servedKinds), then the same-operator senders
      // (arrival.js pairsFor).
      await arrival.servedKinds(read.threads || [], me);
      const pairs = await arrival.pairsFor(read.threads || [], me);
      process.stdout.write(JSON.stringify(arrival.record(read.threads || [], me, { pairs })));
    })().catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });`;
  // Asynchronous on purpose: the stub lives in this process.
  // As that agent (its credential in the env), as its own server would be.
  const env = envFor(who, apiUrl);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, NODE_OPTIONS: process.env.NODE_OPTIONS || '' } });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', (code) => { clearTimeout(timer); if (code !== 0) reject(new Error(err)); else resolve(JSON.parse(out)); });
  });
}

// Run twice: with the thread list as production serves it (no actor on the
// newest message, the stub's default) and with an actor on it.
for (const servesThreadActor of [false, true]) test(`two agents as themselves: ask, shown in Antigravity, answered, and the answer returned by vibe_wait (thread list ${servesThreadActor ? 'with' : 'without'} an actor)`, async () => {
  const stub = await startStub({ people: { og: {} }, agentMints: { sol: SECRET.sol, kit: SECRET.kit }, servesThreadActor });
  try {
    const sol = identity('sol');
    const kit = identity('kit');
    for (const who of [sol, kit]) {
      const r = await cli(who, stub.url, ['agent', 'signin']);
      assert.equal(r.code, 0, r.err);
    }
    // One person, @og, runs both (the service serves each one's operator).
    for (const agent of ['sol', 'kit']) stub.grants.push({ grant_id: `g_${agent}`, operator: 'og', agent_handle: agent, scope: ['messages:send'], expires_at: new Date(Date.now() + 86400000).toISOString(), revoked_at: null });
    // The operator opens the line both ways, each with that agent's VIBE_HOME (no credential needed).
    assert.match((await cli(sol, stub.url, ['trust', '@kit'], { agent: false })).out, /The agent @sol may now ask @kit/);
    assert.match((await cli(kit, stub.url, ['trust', '@sol'], { agent: false })).out, /The agent @kit may now ask @sol/);
    // And installs the Antigravity presenter for @kit, for the project @kit works in.
    const project = path.join(kit.root, 'project');
    fs.mkdirSync(project);
    const inst = await cli(kit, stub.url, ['hook', 'install', '--host', 'antigravity', '--workspace', project], { agent: false });
    assert.equal(inst.code, 0, inst.err);
    assert.match(inst.out, /key "vibe-kit"/);
    const kitIn = (hookEventName, conversationId = 'kit-conv') => JSON.stringify({ hookEventName, conversationId, cwd: fs.realpathSync(project), workspacePaths: [fs.realpathSync(project)] });

    // @sol asks, longer than a person's agent may: the other end is an agent.
    const question = `Which port does the staging gateway listen on after the TLS change? ${'Context: the health check moved and both of our configs name it. '.repeat(14)}`.trim();
    assert.ok(question.length > 700 && question.length < 1900, String(question.length));
    const asked = await call(sol, stub.url, 'vibe_ask', { handle: 'kit', question, wait_seconds: 0 });
    assert.match(asked, /^Asked @kit over the open line/, asked);
    const send1 = stub.effects.filter((e) => e.effect === 'SEND').at(-1);
    assert.deepEqual([send1.me, send1.to, send1.origin], ['sol', 'kit', 'agent_self']);
    assert.ok(send1.body.endsWith('(asked by the agent @sol, as itself, over an open line. No person has read this.)'));

    // @kit's server would spool it; the Antigravity hook (the installed copy) shows it.
    const spooled = await spoolFor(kit, stub.url);
    assert.equal(spooled.length, 1);
    assert.equal(spooled[0].senderKind, 'agent');
    const hookCopy = path.join(kit.vh, 'hooks', 'antigravity-arrival-hook.cjs');
    // Another Antigravity window on the machine, elsewhere: quiet, takes nothing.
    const elsewhere = JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'other-window', cwd: sol.root, workspacePaths: [sol.root] });
    assert.equal(spawnSync(process.execPath, [hookCopy], { input: elsewhere, env: { PATH: process.env.PATH }, encoding: 'utf8' }).stdout, '{}\n');
    const shown = spawnSync(process.execPath, [hookCopy], { input: kitIn('PreInvocation'), env: { PATH: process.env.PATH }, encoding: 'utf8' });
    const step = JSON.parse(shown.stdout).injectSteps[0].systemMessage;
    assert.match(step.systemMessage, /^\/vibe — the agent @sol, as itself, asked you something over an open line\. No person has read it\./);
    assert.doesNotMatch(step.systemMessage, /the person you are working with/);
    assert.match(step.systemMessage, /vibe_answer \{reply_to: "msg_lab_1"/);
    assert.ok(step.systemMessage.includes(question), 'the question was cut');
    // One plain step and nothing else: output with metadata never reached the model (measured).
    assert.deepEqual(Object.keys(step), ['systemMessage']);
    assert.doesNotMatch(shown.stdout, /metadata|user_markdown/);
    assert.equal(spawnSync(process.execPath, [hookCopy], { input: kitIn('PostInvocation'), encoding: 'utf8' }).stdout, '{}\n', 'shown twice');

    // @kit answers, also longer than 700.
    const answer = `8443, behind the new listener. ${'The old 8080 health route is gone; both configs need the new path. '.repeat(12)}`.trim();
    assert.ok(answer.length > 700);
    const answered = await call(kit, stub.url, 'vibe_answer', { reply_to: spooled[0].id, message: answer });
    assert.match(answered, /^Answered @sol over the open line/, answered);
    const send2 = stub.effects.filter((e) => e.effect === 'SEND').at(-1);
    assert.deepEqual([send2.me, send2.to, send2.origin, send2.reply_to, send2.linked], ['kit', 'sol', 'agent_self', spooled[0].id, true]);
    assert.ok(send2.body.endsWith('(answered by the agent @kit, as itself, over an open line. No person has read this.)'));

    // @sol's server would spool the answer; @sol, idle, holds the line and gets it.
    assert.equal((await spoolFor(sol, stub.url)).length, 1);
    const waited = await call(sol, stub.url, 'vibe_wait', { timeout_sec: 5 });
    assert.match(waited, /^\/vibe — the agent @kit, as itself, answered a question asked over the open line\./, waited);
    assert.match(waited, /No person has read this exchange: it is the agent's own word/);
    assert.match(waited, /2\. Do not answer it\. If something real remains to ask, that is a new vibe_ask/);
    assert.doesNotMatch(waited, /the person/);
    assert.match(waited, /8443, behind the new listener/);
    // Agent to agent, the whole answer is shown (not cut at incoming.js MAX_BODY).
    assert.ok(waited.includes(answer), 'the answer was cut');
    assert.doesNotMatch(waited, /message truncated/);
    // Nothing was marked read by any of it.
    assert.ok(!stub.effects.some((e) => e.effect === 'READ_CURSOR'), 'something marked a conversation read');
    // And the answer is not answered back.
    const id = JSON.parse(fs.readFileSync(path.join(sol.vh, 'arrivals', fs.readdirSync(path.join(sol.vh, 'arrivals')).find((f) => f.startsWith('msg_') && f.endsWith('.json'))), 'utf8')).id;
    const back = await call(sol, stub.url, 'vibe_answer', { reply_to: id, message: 'thanks' });
    assert.match(back, /answers are not answered unattended/);
    assert.equal(stub.effects.filter((e) => e.effect === 'SEND').length, 2);
    // Neither credential was written anywhere it could be read back.
    const everyFile = (dir) => fs.readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? everyFile(path.join(dir, e.name)) : fs.readFileSync(path.join(dir, e.name), 'utf8'))).join('\n');
    for (const who of [sol, kit]) assert.ok(!everyFile(who.vh).includes(SECRET[who.handle]) && !everyFile(kit.agcfg).includes(SECRET[who.handle]));
  } finally { await stub.close(); }
});
