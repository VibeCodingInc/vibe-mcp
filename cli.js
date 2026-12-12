#!/usr/bin/env node

/**
 * /vibe CLI entry point
 *
 * Routes commands:
 *   npx slashvibe-mcp        → auto-setup (if TTY + not initialized) or MCP server
 *   npx slashvibe-mcp setup  → interactive setup wizard
 *
 * This file exists because npm rejects "index.js" as a bin script name
 * in some versions (warning: "bin[slashvibe-mcp] script name index.js was invalid").
 * Using a dedicated cli.js avoids the issue entirely.
 */

const args = process.argv.slice(2);

const COMMANDS = ['setup', 'hook', 'trust', 'untrust', 'lines', 'quiet', 'unquiet', 'mute', 'unmute', 'door', 'invisible', 'visible', 'agent', 'operate', 'rapport', 'who', 'pair'];
const USAGE = `slashvibe-mcp: telepathic messaging, inside your coding agent

  npx slashvibe-mcp setup              install: configure your coding agent and sign in with GitHub
  npx slashvibe-mcp setup --from @them same, and the person who invited you is known from the start
  npx slashvibe-mcp hook status        are the Claude Code hooks installed (also: install, uninstall)
  npx slashvibe-mcp hook install --host antigravity --workspace <dir>   for an agent as itself in Antigravity (also: status, uninstall)
  npx slashvibe-mcp hook install --project <dir>   for an agent as itself in Claude Code, in that project only (also: status, uninstall)
  npx slashvibe-mcp trust @handle      open a line with someone you trust (close: untrust @handle)
  npx slashvibe-mcp pair watch <dir> <dir>   see what two agents you run asked and answered, at your next pause (also: pair digest, pair go <id> "...", pair unwatch)
  npx slashvibe-mcp lines              who you have an open line with
  npx slashvibe-mcp quiet              nothing reaches you while you work (undo: unquiet)
  npx slashvibe-mcp mute @handle       one person stops surfacing (undo: unmute @handle)
  npx slashvibe-mcp invisible          be here without showing as here (undo: visible)
  npx slashvibe-mcp rapport            what this machine counts per teammate (also: forget [@handle], decline @handle)
  npx slashvibe-mcp who @handle "..."  who someone is to you, for your agent only (list: who; remove: who @handle --clear)
  npx slashvibe-mcp operate @agent     say you run an agent, so people see "run by @you" (also: renew, revoke)
  npx slashvibe-mcp agent              for an agent signing in as itself, not a person
  npx slashvibe-mcp door https://...   leave a door: a link to what you are building (then: door share, door close)

With no command it sets up on first run in a terminal; a coding agent starts it as an MCP server.
https://github.com/VibeCodingInc/vibe-mcp#readme`;

/**
 * `trust @handle`: open a line, but only with a person who is really there.
 *
 * Refuses, in order and before anything is written: a malformed handle; a
 * person who is not signed in (a line is between two identities); their own
 * handle; a handle /vibe does not know; and any failure to find out (fail
 * closed: "could not check" never opens a line). Then says who it is, in
 * words built here from allow-listed fields, never the server's raw text.
 */
async function trust(typed, line, say) {
  const h = line.norm(typed);
  if (!line.validHandle(h)) throw new Error(`"${typed}" is not a handle. A handle looks like @sam: letters, digits, - and _.`);

  const config = require('./config');
  const authStore = require('./auth-store');
  const cred = authStore.inspectToken(config.getAuthToken());
  if (!cred.ok) throw new Error('Sign in first: npx slashvibe-mcp setup');
  if (String(cred.handle || '').toLowerCase() === h) throw new Error(`@${h} is you.`);

  const base = String(config.getApiUrl ? config.getApiUrl() : (process.env.VIBE_API_URL || 'https://www.slashvibe.dev')).replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  let status; let who = null;
  try {
    const response = await fetch(`${base}/api/identity/${encodeURIComponent(h)}`, { signal: controller.signal, headers: { Accept: 'application/json' } });
    status = response.status;
    if (response.ok) who = await response.json().catch(() => null);
  } catch {
    throw new Error(`Could not reach /vibe to check that @${h} exists. Try again in a moment.`);
  } finally {
    clearTimeout(timer);
  }
  if (status === 404) throw new Error(`There is no @${h} on /vibe. Check the spelling with the person.`);
  if (status !== 200 || !who || String(who.handle || '').toLowerCase() !== h) {
    throw new Error(`Could not confirm that @${h} exists (the check did not answer clearly). Try again in a moment.`);
  }

  const since = Number.isFinite(Date.parse(who.since)) ? new Date(who.since).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : null;
  const operator = typeof who.operator === 'string' && line.validHandle(line.norm(who.operator)) ? line.norm(who.operator) : null;
  const what = who.kind === 'agent' ? `an agent${operator ? ` run by @${operator}` : ''}` : who.kind === 'human' ? 'a person' : 'an account';
  // An agent with nobody named as running it is said to be exactly that.
  say(`@${h} is ${what} on /vibe${since ? `, since ${since}` : ''}.${who.kind === 'agent' && !operator ? ' No operator is named for it.' : ''}`);

  // Run with an agent's own identity directory (VIBE_HOME), by whoever runs
  // it: the line is then the AGENT's, and what crosses it is marked as the
  // agent's own (line.js). Read from the saved session's own claim (minted as
  // an agent), the same claim agent-auth.js trusts; the env is not asked.
  const me = String(cred.handle || '').toLowerCase();
  const mintedAsAgent = (() => { try { return JSON.parse(Buffer.from(String(config.getAuthToken()).split('.')[1], 'base64url').toString('utf8')).mint === 'agent'; } catch { return false; } })();

  line.open(h);
  say(`Open line with @${h}.`);
  if (mintedAsAgent) {
    say(`The agent @${me} may now ask @${h} a question from its work, and answer theirs, without a person approving each message. The code caps it at ${line.MAX_PER_HOUR} messages an hour, asks and answers counted together (${line.AGENT_PAIR_MAX_PER_HOUR} when the service shows @${me} and @${h} as agents run by the same operator), refuses anything shaped like a credential, and marks each message as the agent's own, read by no person. @${h} answers unattended only if a line is opened from @${h}'s side to @${me} too. This machine cannot see whether it has.`);
    say(`Close it (with the same VIBE_HOME): npx slashvibe-mcp untrust @${h}`);
    return;
  }
  say(`Your agent may now ask @${h}'s agent a question from your work, and answer theirs from yours, without stopping you. It is told to give information about the work only; the code caps it at ${line.MAX_PER_HOUR} messages an hour, refuses anything shaped like a credential, and marks each message as your agent's, unread by you. You are told what was said. @${h}'s agent answers yours unattended only if @${h} opens a line with you too; until then your agent's questions wait for @${h} like any message. This machine cannot see whether @${h} has.`);
  say(`Close it: npx slashvibe-mcp untrust @${h}`);
}

/**
 * `door`: leave a link to the thing you are building with people you know.
 *
 *   door                       your door, and who holds it
 *   door https://... [name]    set it (local; tells nobody)
 *   door share [@handle]       leave it with everyone you know, or one of them
 *   door close                 take it down, and tell the people who held it
 *
 * Typed by the person, like `trust`: there is no tool for any of it. Sharing
 * sends one message per person, through the same single send path as every
 * other message, and only to people this person has already written to or has
 * an open line with. Nothing is published anywhere.
 */
/**
 * `pair`: the operator's side of two agents they run (operator.js).
 *
 *   pair watch <dir> <dir>     the two agents' identity directories (VIBE_HOME); read-only
 *   pair unwatch               stop
 *   pair digest                what the pair asked and answered, and decisions waiting, now
 *   pair go <id> "<decision>"  decide a waiting request: the same words to BOTH agents, as
 *                              two separate messages. Shows the exact text and both
 *                              recipients and asks first, in a terminal. Without a
 *                              terminal nothing is sent unless --confirm <sha256> names
 *                              the digest printed in that exact text (there is no
 *                              blanket --yes: skipping the question has to name what
 *                              was seen, so a stray flag cannot send different words).
 *
 * Typed by the person who runs the agents: there is no tool for any of it, so
 * no message can talk an agent into a go.
 */
async function pairCli(argv, say, { confirm = null } = {}) {
  const operator = require('./operator');
  const sub = argv[0];
  if (sub === 'watch') {
    const agents = operator.watch(argv.slice(1));
    say(`Watching @${agents[0].handle} and @${agents[1].handle}. What they ask and answer, and any decision they ask you for, is shown at your next pause (at most every ${Math.round(operator.DIGEST_EVERY_MS / 60000)} minutes, only when something is new). Nothing is read there but their line receipts and decision requests.`);
    return;
  }
  if (sub === 'unwatch') { say(operator.unwatch() ? 'Stopped watching the pair.' : 'No pair was watched.'); return; }
  if (sub === 'digest' || !sub) { say(operator.digestText(operator.collect())); return; }
  if (sub === 'go') {
    if (argv.some((a) => a === '--yes' || a === '-y' || a.startsWith('--yes='))) {
      throw new Error('There is no --yes for a go. Run it in a terminal and answer the question, or pass --confirm <sha256> with the digest shown in the exact text.');
    }
    let confirmDigest = null;
    const rest = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === '--confirm') { confirmDigest = argv[++i] ?? ''; continue; }
      if (a.startsWith('--confirm=')) { confirmDigest = a.slice('--confirm='.length); continue; }
      if (a.startsWith('--')) throw new Error(`Unknown option ${a} for pair go.`);
      rest.push(a);
    }
    if (confirmDigest !== null && !/^[0-9a-f]{16}$/.test(confirmDigest)) throw new Error('--confirm takes the 16-character sha256 shown in the go\'s text.');
    if (rest.length !== 2) throw new Error('Usage: npx slashvibe-mcp pair go <decision-id> "your decision"');
    const config = require('./config');
    const authStore = require('./auth-store');
    const cred = authStore.inspectToken(config.getAuthToken());
    if (!cred.ok) throw new Error('Sign in first: npx slashvibe-mcp setup');
    if (require('./agent-auth').isAgent()) throw new Error('A go is given by the person who runs the agents, from their own identity, not by an agent.');
    authStore.hydrate();
    const me = String(cred.handle || '').toLowerCase();
    const plan = operator.planGo({ id: rest[0], text: rest[1], operator: me });
    say(`Decision ${plan.decision}, asked by @${plan.request.by}: "${plan.request.question}"`);
    say(plan.retry
      ? `Given before and not confirmed for @${plan.recipients.join(' and @')}. This sends the same message again, only there, exactly:`
      : `This goes to @${plan.recipients[0]} and to @${plan.recipients[1]}, as two separate messages, exactly:`);
    say('');
    say(plan.body);
    say('');
    const ask = confirm || (async (q) => {
      if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
      const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
      try {
        // End of input (Ctrl-D) is a no, not a hang.
        const answer = await new Promise((r) => { rl.once('close', () => r('')); rl.question(q, r); });
        return /^y(es)?$/i.test(String(answer).trim());
      } finally { rl.close(); }
    });
    let ok;
    if (confirmDigest !== null) {
      ok = confirmDigest === plan.digest;
      if (!ok) say(`--confirm ${confirmDigest} does not match this go's sha256 ${plan.digest}.`);
    } else {
      ok = await ask(plan.retry ? 'Send it again? [y/N] ' : 'Send it to both? [y/N] ');
      if (!ok && !confirm && !process.stdin.isTTY) say(`No terminal to answer in. To send exactly this, run the same command with --confirm ${plan.digest}`);
    }
    if (!ok) { say('Not sent.'); return; }
    const { deliver } = require('./tools/deliver');
    const hush = async (fn) => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };
    // sendGo re-checks expiry, the pair and the plan at THIS moment (the
    // question may have waited), and persists the plan before delivering.
    const sent = await hush(() => operator.sendGo(plan, { deliver }));
    const tried = Object.keys(sent);
    if (tried.length === 0) say(`Decision ${plan.decision} had already reached @${plan.allRecipients.join(' and @')}.`);
    for (const to of tried) say(sent[to] ? `Sent to @${to}.` : `Not confirmed for @${to}: run the same command again (it delivers at most once to each).`);
    return;
  }
  throw new Error('Usage: npx slashvibe-mcp pair <watch <dir> <dir> | digest | go <id> "decision" | unwatch>');
}

async function doorCli(argv, say) {
  const door = require('./door');
  const line = require('./line');
  const reach = require('./reach');
  const config = require('./config');
  const authStore = require('./auth-store');
  const sub = argv[0];
  const people = () => [...new Set([...reach.known(), ...line.list()])].sort();
  const signedIn = () => {
    const cred = authStore.inspectToken(config.getAuthToken());
    if (!cred.ok) throw new Error('Sign in first: npx slashvibe-mcp setup');
    authStore.hydrate();
    return String(cred.handle || '').toLowerCase();
  };
  const send = async (to, message) => {
    const { deliver } = require('./tools/deliver');
    const r = await deliver({ to, message });
    return Boolean(r && r.data && r.data.sent);
  };
  // deliver() and the store talk on stderr; a person typing a command wants the outcome.
  const hush = async (fn) => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };

  if (!sub) {
    const mine = door.mine();
    if (!mine) {
      say('You have not left a door.');
      say('A door is a link to the thing you are building. The people you leave it with can say "visit @you" and step in.');
      say('Leave one: npx slashvibe-mcp door https://your-project.dev "what it is"');
      return;
    }
    const told = Object.keys(mine.told).sort();
    say(`\u{1F6AA} Your door${mine.name ? `: "${mine.name}"` : ''}`);
    say(`   ${mine.url}`);
    say(told.length ? `   left with: ${told.map((h) => `@${h}`).join(', ')}` : '   not left with anyone yet');
    say('Leave it with the people you know: npx slashvibe-mcp door share   ·   take it down: npx slashvibe-mcp door close');
    return;
  }

  if (sub === 'share') {
    if (argv.length > 2) throw new Error('One person at a time, or nobody for everyone you know: npx slashvibe-mcp door share @handle');
    const mine = door.mine();
    if (!mine) throw new Error('You have not left a door yet: npx slashvibe-mcp door https://your-project.dev "what it is"');
    const me = signedIn();
    const known = people().filter((h) => h !== me);
    let targets;
    if (argv[1]) {
      const h = line.norm(argv[1]);
      if (!line.validHandle(h)) throw new Error(`"${argv[1]}" is not a handle.`);
      // The rule that keeps a door among people you know lives here, in code.
      if (!known.includes(h)) throw new Error(`You have not written to @${h}, so your door stays closed to them. Write to them first, then share it.`);
      targets = [h];
    } else {
      targets = known;
    }
    if (targets.length === 0) {
      say('There is nobody to leave it with yet. A door goes to people you know: someone you have written to, or opened a line with.');
      return;
    }
    const fresh = targets.filter((h) => !mine.told[h]);
    const now = fresh.slice(0, door.MAX_SHARE);
    const left = []; const failed = [];
    for (const h of now) {
      // eslint-disable-next-line no-await-in-loop
      if (await hush(() => send(h, door.card(me, mine.url, mine.name)))) { door.markTold(h); left.push(h); } else failed.push(h);
    }
    const already = targets.filter((h) => mine.told[h]);
    if (left.length) say(`\u{1F6AA} Door left with ${left.map((h) => `@${h}`).join(', ')}. They can say "visit @${me}".`);
    if (already.length) say(`Already had it: ${already.map((h) => `@${h}`).join(', ')}.`);
    if (failed.length) { say(`Could not reach: ${failed.map((h) => `@${h}`).join(', ')}. Nothing was left with them; run it again.`); process.exitCode = 1; }
    if (fresh.length > now.length) say(`${fresh.length - now.length} more people you know were not told (at most ${door.MAX_SHARE} at a time). Run it again for the rest.`);
    if (left.length) say('You are not told who visits. Take it down: npx slashvibe-mcp door close');
    return;
  }

  if (sub === 'close') {
    const mine = door.mine();
    if (!mine) { say('You have no door open.'); return; }
    const told = Object.keys(mine.told).sort();
    let me = null;
    if (told.length) me = signedIn();
    const reached = []; const failed = [];
    for (const h of told) {
      // eslint-disable-next-line no-await-in-loop
      if (await hush(() => send(h, door.closedCard(me)))) reached.push(h); else failed.push(h);
    }
    door.clear();
    say('Door closed. The link itself is yours; this only stops /vibe leading people to it.');
    if (reached.length) say(`Told: ${reached.map((h) => `@${h}`).join(', ')}.`);
    if (failed.length) { say(`Could not tell: ${failed.map((h) => `@${h}`).join(', ')}. Their /vibe may still show it.`); process.exitCode = 1; }
    return;
  }

  // Anything else is the link, followed by its name in the person's words.
  const next = door.set(sub, argv.slice(1).join(' '));
  const known = people();
  say(`\u{1F6AA} Your door${next.name ? `: "${next.name}"` : ''}`);
  say(`   ${next.url}`);
  const told = Object.keys(next.told);
  if (told.length) say(`   still left with: ${told.sort().map((h) => `@${h}`).join(', ')}`);
  else say('Nobody has been told. A door is not published anywhere; it goes only to people you choose.');
  say(known.length
    ? `Leave it with the people you know (${known.slice(0, 8).map((h) => `@${h}`).join(', ')}${known.length > 8 ? `, +${known.length - 8}` : ''}): npx slashvibe-mcp door share   ·   or one of them: door share @handle`
    : 'When you have written to someone, leave it with them: npx slashvibe-mcp door share');
}

/**
 * `agent`: this process as an agent identity (agent-auth.js).
 *
 *   agent            who this is configured to be, and whether it is signed in
 *   agent signin     sign in now with the agent's credential (no browser)
 *
 * The credential comes from the environment (VIBE_AGENT_MINT_FILE or
 * VIBE_AGENT_MINT) and is never printed.
 */
async function agentCli(argv, say) {
  const agentAuth = require('./agent-auth');
  const me = agentAuth.configured();
  if (!me) {
    say('This is not set up as an agent.');
    say('An agent signs in as itself with its own credential, set in the env of its vibe server:');
    say('  VIBE_AGENT_HANDLE=<handle>  VIBE_AGENT_MINT_FILE=<file holding the credential>  VIBE_HOME=<its own directory>');
    say('The credential is issued per agent by the people who run /vibe. A person signs in with: npx slashvibe-mcp setup');
    return;
  }
  if (me.problem) throw new Error(`@${me.handle} cannot sign in: ${me.problem}.`);
  const hush = console.error; console.error = () => {};
  let state;
  try { state = await agentAuth.ensureSession({ force: argv[0] === 'signin' }); } finally { console.error = hush; }
  if (!state.ok) throw new Error(agentAuth.scrub(state.message));
  const until = state.expiresAt ? new Date(state.expiresAt).toISOString().slice(0, 10) : null;
  say(`\u{1F916} @${me.handle} is signed in to /vibe as an agent${until ? `, until ${until}` : ''}${state.minted ? ' (new session)' : ''}.`);
  if (state.message) say(agentAuth.scrub(state.message));
  const who = await agentAuth.publicIdentity(me.handle);
  if (who && who.operator) say(`Run by @${who.operator}. People see that beside this agent's name.`);
  else if (who) say(`No operator is named. The person who runs this agent names themselves, signed in as themselves: npx slashvibe-mcp operate @${me.handle}`);
  else say('Could not read how /vibe shows this agent right now.');
}

/**
 * `operate`: a PERSON says "I run this agent".
 *
 *   operate                      the agents you operate
 *   operate @agent [--days N]    name yourself its operator (1 to 30 days; default 30)
 *   operate renew @agent         replace your grant with a fresh one
 *   operate revoke @agent        stop being named
 *
 * The service wants proof of both halves in one request: your own sign-in, and
 * the agent's credential (so nobody can put their name on an agent they do not
 * run). The credential is read from VIBE_AGENT_MINT_FILE or VIBE_AGENT_MINT for
 * this one command, never from the command line, and never printed.
 */
async function operateCli(argv, say) {
  const fs = require('fs');
  const path = require('path');
  const agentAuth = require('./agent-auth');
  const config = require('./config');
  const authStore = require('./auth-store');
  const { vibeHome } = require('./vibe-home');
  if (process.env.VIBE_AGENT_HANDLE) throw new Error('An agent cannot name its own operator. Run this as the person, without VIBE_AGENT_HANDLE.');
  const secret = agentAuth.credentialForOperator();
  const flags = argv.filter((a) => a.startsWith('--'));
  const words = argv.filter((a) => !a.startsWith('--'));
  if (flags.some((f) => !/^--days(=\d+)?$/.test(f))) throw new Error('The only option is --days=N. The agent\'s credential is never given on the command line; put it in a file and set VIBE_AGENT_MINT_FILE.');
  const verb = ['renew', 'revoke'].includes(words[0]) ? words.shift() : (words.length ? 'grant' : 'list');
  if (words.length > 1) throw new Error('One agent at a time: npx slashvibe-mcp operate @agent');

  const cred = authStore.inspectToken(config.getAuthToken());
  if (!cred.ok) throw new Error('Sign in as yourself first: npx slashvibe-mcp setup');
  authStore.hydrate();
  const me = String(cred.handle || '').toLowerCase();
  const base = String(config.getApiUrl()).replace(/\/+$/, '');
  const call = async (method, query, body, withAgent) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const r = await fetch(`${base}/api/operator-grants${query || ''}`, {
        method, signal: controller.signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${authStore.getToken() || config.getAuthToken()}`, ...(withAgent ? { 'x-agent-mint': secret } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    } catch { throw new Error('Could not reach /vibe. Nothing was changed.'); } finally { clearTimeout(timer); }
  };
  const WHY = {
    principal_credential_required: 'Your sign-in is an older kind that cannot name an operator. Sign in again: npx slashvibe-mcp setup',
    identity_not_attested: 'Your handle has no GitHub-attested identity yet. Sign in again: npx slashvibe-mcp setup',
    credential_superseded: 'Your sign-in no longer matches this handle. Sign in again: npx slashvibe-mcp setup',
    agent_credential_required: 'That is not this agent\'s credential. Only the person who holds an agent\'s credential can name themselves its operator.',
    agent_not_found: 'That handle is not an agent on /vibe yet. The agent has to sign in once as itself first (npx slashvibe-mcp agent signin, in its own env).',
    live_grant_exists: 'This agent already has an operator named. If it is you: npx slashvibe-mcp operate renew @agent. If it is someone else, they must revoke first; an operator is never silently replaced.',
    unauthorized: 'Sign in as yourself first: npx slashvibe-mcp setup',
  };
  const refuse = (r) => { throw new Error(agentAuth.scrub(WHY[r.body && r.body.error] || (r.body && r.body.message) || `The service refused (${r.status}). Nothing was changed.`)); };
  const noteFile = path.join(vibeHome(), 'operating.json');
  const notes = () => { try { const v = JSON.parse(fs.readFileSync(noteFile, 'utf8')); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
  const remember = (agent, value) => {
    const all = notes(); if (value) all[agent] = value; else delete all[agent];
    try { fs.mkdirSync(path.dirname(noteFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(noteFile, JSON.stringify(all, null, 2), { mode: 0o600 }); } catch {}
  };
  const day = (iso) => (Number.isFinite(Date.parse(iso)) ? new Date(iso).toISOString().slice(0, 10) : 'an unknown date');
  const listLive = async () => {
    const r = await call('GET');
    if (r.status !== 200) refuse(r);
    return (r.body.grants || []).filter((g) => g && !g.revoked_at && Date.parse(g.expires_at) > Date.now());
  };

  if (verb === 'list') {
    const live = await listLive();
    if (!live.length) { say('You are not named as the operator of any agent.'); say('Name yourself: npx slashvibe-mcp operate @agent   (with that agent\'s credential in VIBE_AGENT_MINT_FILE)'); return; }
    say('You are named as the operator of:');
    for (const g of live) say(`  @${agentAuth.norm(g.agent_handle)} until ${day(g.expires_at)}`);
    say('Renew: npx slashvibe-mcp operate renew @agent   ·   stop: npx slashvibe-mcp operate revoke @agent');
    return;
  }

  const agent = agentAuth.norm(words[0]);
  if (!agentAuth.HANDLE.test(agent)) throw new Error(`"${words[0] || ''}" is not a handle. Which agent? npx slashvibe-mcp operate @agent`);
  if (agent === me) throw new Error(`@${agent} is you. An operator is a person who runs an agent.`);

  if (verb === 'revoke' || verb === 'renew') {
    const mine = (await listLive()).find((g) => agentAuth.norm(g.agent_handle) === agent);
    if (!mine && verb === 'revoke') { remember(agent, null); say(`You are not named as @${agent}'s operator.`); return; }
    if (mine) {
      if (verb === 'renew' && !secret) throw new Error(`Renewing needs @${agent}'s credential: set VIBE_AGENT_MINT_FILE for this command. Nothing was changed.`);
      const r = await call('DELETE', `?grant_id=${encodeURIComponent(mine.grant_id)}`);
      if (r.status !== 200) refuse(r);
      remember(agent, null);
      if (verb === 'revoke') { say(`You are no longer named as @${agent}'s operator. Messages it already sent keep saying who ran it then.`); return; }
    }
  }

  if (!secret) throw new Error(`Naming yourself @${agent}'s operator needs that agent's own credential, as proof you run it. Put it in a file and run:\n  VIBE_AGENT_MINT_FILE=<that file> npx slashvibe-mcp operate @${agent}`);
  const daysFlag = flags.find((f) => f.startsWith('--days='));
  const days = daysFlag ? Number(daysFlag.split('=')[1]) : 30;
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error('--days must be between 1 and 30. The service does not name an operator for longer than 30 days at a time.');
  const r = await call('POST', '', { agent_handle: agent, expires_in_hours: days * 24, scope: ['messages:send'] }, true);
  if (r.status !== 200 || !r.body.success) refuse(r);
  remember(agent, { expires_at: r.body.expires_at, grant_id: r.body.grant_id });
  say(`\u{1F916} @${agent} is now shown as an agent run by @${me}, until ${day(r.body.expires_at)}.`);
  say('That covers what it sends from now on. It ends on that date unless you renew it:');
  say(`  npx slashvibe-mcp operate renew @${agent}   ·   stop being named: npx slashvibe-mcp operate revoke @${agent}`);
}

if (require.main !== module) {
  // Loaded, not run: requiring this file must do nothing (see setup.js run()).
} else if (['help', '--help', '-h'].includes(args[0])) {
  process.stdout.write(`${USAGE}\n`);
} else if (['--version', '-v', 'version'].includes(args[0])) {
  process.stdout.write(`${require('./package.json').version}\n`);
} else if (args[0] && process.stdin.isTTY && !COMMANDS.includes(args[0]) && !args.includes('setup')) {
  // A person typed something we do not know. This used to fall through to the
  // full setup: "--help" wrote agent configs and opened GitHub in a browser.
  // Only on a terminal: a host that launches the server with arguments of its
  // own must still get the server.
  process.stderr.write(`Unknown command: ${args[0]}\n\n${USAGE}\n`);
  process.exitCode = 1;
} else if (args[0] === 'hook') {
  require('./hook-cli')
    .run(args.slice(1))
    .catch((error) => {
      if (args[1] === 'run') {
        process.stdout.write(JSON.stringify({ suppressOutput: true }));
      } else {
        process.stderr.write(`${error?.message || error}\n`);
        process.exitCode = 1;
      }
    });
} else if (['trust', 'untrust', 'lines'].includes(args[0])) {
  // Open lines (line.js). This command, typed by the person, is the ONLY way a
  // line opens; nothing a session's agent can call does it.
  const line = require('./line');
  const say = (t) => process.stdout.write(`${t}\n`);
  try {
    if (['trust', 'untrust'].includes(args[0]) && args.length > 2) {
      // One handle, exactly as typed. "trust @sam and @ada" must not quietly
      // open a line with whoever the first word happens to name.
      throw new Error(`One handle at a time: npx slashvibe-mcp ${args[0]} @handle`);
    } else if (args[0] === 'trust' && args[1]) {
      // Opening a line is a grant to a specific person, so it is checked like
      // one: a typo must not hand the line to whoever owns the misspelling.
      trust(args[1], line, say).catch((error) => {
        process.stderr.write(`${error?.message || error}\nNo line was opened.\n`);
        process.exitCode = 1;
      });
    } else if (args[0] === 'untrust' && args[1]) {
      say(line.close(args[1]) ? `Closed the line with @${line.norm(args[1])}.` : `There was no open line with @${line.norm(args[1])}.`);
    } else {
      const open = line.list();
      say(open.length ? `Open lines: ${open.map((h) => `@${h}`).join(', ')}` : 'No open lines.');
      if (open.length) say('These are the lines you opened. Whether each person opened one with you is not visible here.');
      say('Open one: npx slashvibe-mcp trust @handle   ·   close one: npx slashvibe-mcp untrust @handle');
    }
  } catch (error) {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = 1;
  }
} else if (args[0] === 'agent' || args[0] === 'operate') {
  // An agent as itself, and the person who runs it (agent-auth.js).
  (args[0] === 'agent' ? agentCli : operateCli)(args.slice(1), (t) => process.stdout.write(`${t}\n`)).catch((error) => {
    process.stderr.write(`${require('./agent-auth').scrub(error?.message || error)}\n`);
    process.exitCode = 1;
  });
} else if ((args.includes('setup') || (args.length === 0 && process.stdin.isTTY)) && require('./agent-auth').isAgent()) {
  // Setup is a person signing in through GitHub. An agent that did that would
  // become a person as far as /vibe knows.
  process.stderr.write(`This is set up as the agent @${require('./agent-auth').configured().handle}. Setup is for people. An agent signs in with: npx slashvibe-mcp agent signin\n`);
  process.exitCode = 1;
} else if (args[0] === 'pair') {
  // The operator's side of an agent pair (operator.js). Typed by the person.
  pairCli(args.slice(1), (t) => process.stdout.write(`${t}\n`)).catch((error) => {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = 1;
  });
} else if (args[0] === 'door') {
  // A door (door.js). Typed by the person; nothing a session's agent can call sets or shares one.
  doorCli(args.slice(1), (t) => process.stdout.write(`${t}\n`)).catch((error) => {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = 1;
  });
} else if (['quiet', 'unquiet', 'mute', 'unmute', 'invisible', 'visible'].includes(args[0])) {
  // Who may reach you while you work (reach.js). Local, and yours to type.
  const reach = require('./reach');
  const say = (t) => process.stdout.write(`${t}\n`);
  try {
    if (args[0] === 'invisible') { reach.setInvisible(true); say('Invisible. Your sessions stop saying you are here, so you drop off other people\'s lists within about ten minutes. You still see who is here, and messages still reach you. Turn it off: npx slashvibe-mcp visible'); }
    else if (args[0] === 'visible') { reach.setInvisible(false); say('Visible. You show as here while you are in a session.'); }
    else if (args[0] === 'quiet') { reach.setQuiet(true); say('Quiet. Nothing will reach you while you work; messages wait until you ask what is waiting. Turn it off: npx slashvibe-mcp unquiet'); }
    else if (args[0] === 'unquiet') { reach.setQuiet(false); say('Quiet is off. Messages from people you know reach you while you work again.'); }
    else if (args[0] === 'mute' && args[1]) { const h = reach.mute(args[1]); say(`Muted @${h}. Their messages will not surface in your sessions; they stay in the conversation. Undo: npx slashvibe-mcp unmute @${h}`); }
    else if (args[0] === 'unmute' && args[1]) { say(reach.unmute(args[1]) ? `Unmuted @${reach.norm(args[1])}.` : `@${reach.norm(args[1])} was not muted.`); }
    else { const m = reach.muted(); say(`${reach.isQuiet() ? 'Quiet is on.' : 'Quiet is off.'} ${m.length ? `Muted: ${m.map((h) => `@${h}`).join(', ')}` : 'Nobody is muted.'}`); say('npx slashvibe-mcp quiet | unquiet | mute @handle | unmute @handle'); }
  } catch (error) {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = 1;
  }
} else if (args[0] === 'who') {
  // Who someone is to you (who.js): one line in your words, for your agent,
  // kept on this machine. Never sent, never shown to them.
  const who = require('./who');
  const say = (t) => process.stdout.write(`${t}\n`);
  try {
    // who                          list
    // who @h                       show one
    // who @h --clear               remove (also: who --clear @h)
    // who @h <note...>             set; everything after the handle is the note,
    // who @h -- <note...>          so a note may begin with "--" (after -- always).
    const rest = args.slice(1);
    let target = null; let clearIt = false; let noteWords = [];
    if (rest[0] === '--clear') {
      clearIt = true;
      if (rest.length !== 2) throw new Error('Whose line? npx slashvibe-mcp who @handle --clear');
      target = rest[1];
    } else if (rest.length) {
      target = rest[0];
      const after = rest.slice(1);
      if (after[0] === '--') noteWords = after.slice(1);
      else if (after.length === 1 && after[0] === '--clear') clearIt = true;
      else if (after.length === 1 && /^--[a-z][a-z-]*$/.test(after[0])) {
        // One bare word shaped like an option is far more likely a mistyped option than a note.
        throw new Error(`The only option is --clear: npx slashvibe-mcp who @handle --clear (if "${after[0]}" is the note, put -- before it)`);
      } else noteWords = after;
    }
    if (target !== null && /^--/.test(target)) throw new Error('The only option is --clear: npx slashvibe-mcp who @handle --clear');
    if (target === null) {
      const all = who.all();
      if (!all.length) {
        say('No one noted yet.');
        say('Tell your agent who someone is to you, so it knows who to ask when the work needs them:');
        say('  npx slashvibe-mcp who @walt "my dad; owns Walt\'s Hauling, knows the trucks and prices"');
      } else {
        for (const e of all) say(`@${e.handle}: "${who.quoted(e.line)}"`);
      }
      say('Kept on this machine (who.json) for your agent only. The package never sends it. Remove one: npx slashvibe-mcp who @handle --clear');
    } else {
      const h = who.norm(target);
      if (!who.validHandle(h)) throw new Error(`"${target}" is not a handle. A handle looks like @sam: letters, digits, - and _.`);
      if (clearIt) {
        say(who.clear(h) ? `Removed what you noted about @${h}.` : `You had not noted anything about @${h}.`);
      } else if (noteWords.length === 0) {
        const line = who.of(h);
        say(line ? `@${h}: "${who.quoted(line)}"` : `You have not noted who @${h} is to you. npx slashvibe-mcp who @${h} "my dad; owns the business"`);
      } else {
        const got = who.set(h, noteWords.join(' '));
        say(`Noted, on this machine only: @${got.handle}: "${who.quoted(got.line)}"`);
        if (got.line.endsWith('\u2026')) say(`(cut to ${who.MAX_LINE} characters)`);
        say(`Your agent sees this when it thinks about who could help with the work. The package never sends it, and @${got.handle} never sees it. Remove it: npx slashvibe-mcp who @${got.handle} --clear`);
      }
    }
  } catch (error) {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = 1;
  }
} else if (args[0] === 'rapport') {
  // What rapport.js remembers: counts and dates only, local, yours to read and erase.
  const rapport = require('./rapport');
  const say = (t) => process.stdout.write(`${t}\n`);
  try {
    if (args[1] === 'forget') {
      const gone = rapport.forget(args[2]);
      say(gone.length ? `Forgotten: ${gone.map((h) => `@${h}`).join(', ')}.` : 'Nothing to forget.');
    } else if (args[1] === 'decline' && args[2]) {
      say(`/vibe will not suggest a line with @${rapport.decline(args[2])}.`);
    } else {
      const all = Object.entries(rapport.read()).sort(([a], [b]) => a.localeCompare(b));
      if (!all.length) say('Nothing remembered yet.');
      for (const [h, e] of all) {
        const offer = e.offer ? ` · offer ${e.offer.state} ${new Date(e.offer.at).toISOString().slice(0, 10)}` : '';
        say(`@${h}: ${e.unchanged} sent unchanged, ${e.edited} sent after an edit, ${e.replies} replies${e.lastAt ? ` · last ${new Date(e.lastAt).toISOString().slice(0, 10)}` : ''}${offer}`);
      }
      say('Counts only, kept on this machine (rapport.json), never sent. Erase: npx slashvibe-mcp rapport forget [@handle]');
    }
  } catch (error) {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = 1;
  }
} else if (args.includes('setup')) {
  require('./setup.js').run();
} else if (process.stdin.isTTY) {
  // Running from terminal (not as MCP server)
  const config = require('./config');
  const authStore = require('./auth-store');

  // A TOKEN EXISTING IS NOT BEING SIGNED IN.
  //
  // This used to pass on `config.getAuthToken()` being truthy, which is true of a
  // credential that expired months ago. On a Mac Studio holding a token 23 days dead it
  // printed "/vibe is configured" and suggested restarting the coding agent — advice that
  // cannot help, given to someone whose only real problem was that they were signed out.
  // The recovery path told them there was nothing to recover.
  const cred = authStore.inspectToken(config.getAuthToken());

  if (!config.isInitialized() && !cred.ok) {
    // Never signed in — set up.
    require('./setup.js').run();
  } else if (!cred.ok && cred.reason !== 'none') {
    // Signed in once, not any more. Say which, and fix it rather than describing it.
    const when = cred.expiresAt
      ? ` (it expired ${Math.max(1, Math.round((Date.now() - cred.expiresAt) / 86400000))} days ago)`
      : '';
    console.log(cred.handle
      ? `Your /vibe sign-in for @${cred.handle} is no longer valid${when}.`
      : `Your /vibe sign-in is no longer valid${when}.`);
    console.log('Signing you back in...');
    console.log('');
    require('./setup.js').run();
  } else {
    // Genuinely signed in — say WHO, because a status line that cannot name you is the
    // one that hid this in the first place.
    console.log(cred.handle
      ? `/vibe is configured — signed in as @${cred.handle}.`
      : '/vibe is configured.');
    console.log('Restart your Claude Code session to connect.');
    console.log('');
    console.log('Commands:');
    console.log('  npx slashvibe-mcp setup   — re-run setup wizard');
    console.log('');
    // The name to type is the one installed for them (/vibe-moves beside a /vibe
    // of their own); with none there, only the spoken line.
    let cmd = null;
    try { cmd = require('./host-command').installedName(); } catch { cmd = null; }
    console.log(cmd
      ? `In Claude Code, type: ${cmd} (or say "what's waiting on /vibe") to get started.`
      : 'In your coding agent, say "what\'s waiting on /vibe" to get started.');
    process.exit(0);
  }
} else {
  // Running as MCP server (stdin is a pipe from Claude Code).
  //
  // The same shape is an agent running the install line for its person from a
  // shell tool: no terminal, so no setup, and until now no word of why. Say it
  // once on stderr (a host ignores it; an agent's shell shows it). Only before
  // first sign-in, so a working install stays silent.
  try {
    const config = require('./config');
    if (!config.isInitialized() && !config.getAuthToken()) {
      process.stderr.write('slashvibe-mcp: no terminal here, so this started as an MCP server and is waiting for a coding agent. To install /vibe, run: npx slashvibe-mcp setup\n');
    }
  } catch {}
  require('./index.js').start();
}
