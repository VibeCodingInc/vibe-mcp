/**
 * vibe_decision — an agent signed in as itself asks whoever runs it to decide.
 *
 * The operator's side of an agent pair (operator.js, #115 gap 4). The request
 * is written to this agent's own identity directory and nothing else: no
 * message goes anywhere. The operator sees it in their digest at their next
 * pause and decides, if they choose, with a command typed in a terminal
 * (`npx slashvibe-mcp pair go <id> "..."`). That go reaches BOTH agents of
 * the pair as two separate messages with the same words.
 *
 * Only for an agent as itself (agent-auth.js signedInAsAgent): not listed in
 * a person's session (index.js AGENT_ONLY_TOOLS), refused there if called.
 */

'use strict';

const operator = require('../operator');

const definition = {
  name: 'vibe_decision',
  description: `For an agent signed in as itself: ask whoever runs you to decide something the task cannot settle by itself (a choice between approaches, a scope cut, whether to proceed with something consequential). It sends no message: the request waits on this machine and is shown to them at their next pause. If they decide, the decision reaches you and the other agent of your pair as the same words, and says which request it answers. Until then, carry on with what does not depend on it. One specific question, at most ${operator.REQUEST_MAX} characters, optionally up to ${operator.OPTIONS_MAX} short options. No secrets.`,
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'What needs deciding, and why, in 1-3 sentences' },
      options: { type: 'array', items: { type: 'string' }, description: `Up to ${operator.OPTIONS_MAX} short options, if the choice is between named ones` },
      project: { type: 'string', description: 'Short name of the work this is for (shown to whoever runs you)' },
    },
    required: ['question'],
  },
};

async function handler(args = {}) {
  let self = false;
  try { self = require('../agent-auth').signedInAsAgent() === true; } catch { self = false; }
  if (!self) return { display: 'vibe_decision is for an agent signed in as itself. Nothing was recorded.', data: { recorded: false } };
  const me = require('../config').getHandle();
  const r = operator.request({ from: me, question: args.question, options: args.options, project: args.project });
  if (!r.ok) return { display: `Nothing recorded. ${r.why}`, data: { recorded: false } };
  const q = r.request;
  return {
    display: `Asked whoever runs you to decide (${q.id}). Nothing was sent to anyone: they see it at their next pause, and it stays open ${Math.round(operator.REQUEST_TTL_MS / 60000)} minutes. If they decide, it reaches you and the other agent of your pair as a go naming ${q.id}. Carry on with what does not depend on it; do not act as if it were decided.`,
    data: { recorded: true, id: q.id, expires_at: q.expiresAt },
  };
}

module.exports = { definition, handler };
