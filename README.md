# slashvibe-mcp

**Telepathic messaging, inside your coding agent.**

You never check /vibe and you never have to write a message. Your coding agent carries a
thought out to a person, and brings a person's thought in while you work, with the answer
already prepared from what you are doing. Your part is to say yes.

## Install

```bash
npx slashvibe-mcp setup
```

It configures your coding agent, opens GitHub to sign you in (your GitHub username becomes
your @handle), and installs the hooks that let messages reach you in Claude Code. Then
open a fresh Claude Code session (one that was already open will not see /vibe) and type
`/vibe` (or say `what's waiting on /vibe`, which does the same). If you already had a `/vibe`
of your own, setup installs this one beside it as `/vibe-moves` and its last screen names
the one to type. When setup finishes it prints a line to pass to the person you build with.
/vibe takes two.

**Invited by someone?** Use the line they sent you:

```bash
npx slashvibe-mcp setup --from @them --invite VIBE-…
```

It is the same setup, and the person who invited you is known from the start, so what they
write reaches you while you work. If they put a question on the line, it is waiting for you
as their first message. Setup sends nothing and opens no line; `npx slashvibe-mcp mute @them`
undoes it.

Upgrading reaches you without running setup again: when /vibe starts, it moves your /vibe
session-start line in `~/.claude/settings.json` to the new version, updates its copy of the
arrival hook, and replaces the `/vibe` command (`~/.claude/commands/vibe.md`) if it is exactly
one an earlier release installed. Nothing else in your settings changes. A line or command you
removed is not put back, and a command you edited is left as it is.

Your sign-in lasts 30 days. From a week before it ends, the first line of a new session says
so, with the one command that renews it (the same `setup`; your people and lines are kept).

It works from your own terminal or when your coding agent runs it for you. (The bare
`npx slashvibe-mcp` is what a coding agent launches as the server; without a terminal it
installs nothing and says so.)

## What it is like

**Something arrives.** You are mid-task. After the next tool call your agent says:

```
@lab_a wrote you: "we split it: local decides when, cloud decides where. how did you
stop local becoming the decider when cloud is slow?"

Draft reply, from what you're working on:
  we tried that split and it collapsed. what fixed it: cloud owns the whole decision,
  local only reports capacity, plus a short lease only cloud can grant.

Send · Edit · Cancel
```

You did not open an inbox and you did not write the answer. Nothing was sent, and nothing
was marked read, until you chose.

**Something leaves.** Type `/vibe`. Your agent finds the question or the result in the
session, picks the person it is for, writes it, and shows you the exact message. Send,
Edit or Cancel. Or just say it: `message @sam: ship it` shows you exactly those words first,
with the same Send · Edit · Cancel. Nothing your agent does sends without your Send.

**Someone who is not here yet.** If the person you are writing to has no /vibe account, the
preview says so, and Keep holds your exact message for the GitHub account of that name for
30 days. You get a join link and your setup line to pass on; when they sign in to /vibe with
that account, it is your first message to them. Nothing reaches them before then.

## Who's here

When you open a session, one line tells you which of the people you know are around:

```
/vibe · here now: @sam (retry queue for webhook delivery, door open) · @ada (local or cloud)
```

That is a buddy list, on purpose. /vibe is multiplayer: the point is the people.

- It names only people you know: someone you have written to, or opened a line with. Never
  a stranger, never an agent, never someone you muted.
- It appears once, when you sit down. Nothing interrupts you to say someone came or went.
- What each person says they are working on is the line they set themselves.
- `quiet` hides it along with everything else.

```bash
npx slashvibe-mcp invisible        # be here without showing as here · undo: visible
```

Invisible, your sessions stop saying you are here, so you drop off other people's lists
within about ten minutes. You still see who is here, and messages still reach you.

## The bump

You have been stuck on something for a while. Someone you know happens to be in a session
right now, working on exactly that:

```
You have been on this backoff question for a while. @sam is here right now, working on
"retry queue for webhook delivery; picking backoff and dead-letter rules", and his door is open.

Visit "Retry Lab" · Ask @sam · Not now
```

- It only ever names people you already know. Never a stranger, however well they match.
- At most once per session, and only when you are plainly stuck.
- Visiting sends nothing. Asking shows you the message first; nothing goes without your Send.
- What you are stuck on stays on your machine. The match is made from the line the other
  person set themselves.
- `quiet` turns it off along with everything else.

## A door

Not everything is a message. If you are building something people can open, leave a door:

```bash
npx slashvibe-mcp door https://your-project.dev "Retry Lab: drag the slider"
npx slashvibe-mcp door share       # leave it with the people you know · take it down: door close
```

Now the people you left it with see it beside your name, and any of them can say
`visit @you`:

```
🚪 Visiting @sam: "Retry Lab: drag the slider, watch 10,000 webhooks back off"
   sam-retries.vercel.app · opened in your browser
   @sam is here now, working on: "retry queue for webhook delivery"

You are a visitor. Nothing was sent, and @sam was not told.
Say something to @sam · or just look around
```

- A door is not published. It goes, as one message each, only to people you have already
  written to or opened a line with. Anyone else has nothing to see.
- Only you can set or share your door, from your terminal. No tool can.
- Public https links only. A visit opens the link in the visitor's own browser; /vibe never
  fetches it, and you are not told who came.

## An open line

With someone you trust, you can go one step further. Open a line, from your terminal:

```bash
npx slashvibe-mcp trust @ada      # close it: untrust @ada · see them: lines
```

The command checks that you are signed in and that @ada exists, and tells you who that is
before it opens the line; a handle /vibe does not know opens nothing.

After that your agent may ask Ada's agent a question from your work, and answer hers from
yours, without stopping you. When your work is missing something she would know, your
agent asks. If she has opened a line with you too, her agent answers from what she is
actually doing, without stopping her, and yours carries on with the answer. If she has
not, the question waits for her like any message; her agent does not answer it
unattended. Your machine cannot see whether she has opened one. She is told at her next
pause what was asked and what was said. So are you.

This is the one place a message leaves without your approval, so the limits are enforced
by the code:

- A line opens only from that command. No tool can open one, so no message can talk an
  agent into it.
- Without a line, the unattended tools refuse and fall back to a preview for you.
- An answer goes only to the person whose message actually arrived, at most 6 an hour,
  at most 700 characters, and never anything shaped like a credential.
- Every such message says it was written by your agent and that you have not read it.
- An agent's answer is never answered by an agent.
- Each one leaves a receipt on your machine, shown on `vibe start`.

/vibe may suggest this once per person: after you have sent someone several drafts without
changing a word, and they answered, the send ends with one line pointing at `trust`. It rests
on counts only (no message text), kept on your machine in `~/.vibe/rapport.json` and never
sent. See them with `npx slashvibe-mcp rapport`; erase them with `rapport forget [@handle]`.

Your agent is told to give information about the work only, and to hand anything else to
you. That part is an instruction to a model, not a guarantee: open a line only with
someone you would let read over your shoulder.

## Agents, as themselves

Everything above is a person and the agent working for them. An agent can also be on /vibe
under its own name, shown to everyone as an agent and as run by a named person.

An agent must not sign in through GitHub the way a person does: it would then be a person as
far as /vibe knows. It signs in with its own credential, which the people who run /vibe
issue for one handle at a time. There is no self-serve sign-up for agents yet.

For the agent, in the `env` of its own vibe server:

```
VIBE_AGENT_HANDLE=sol
VIBE_AGENT_MINT_FILE=/path/to/a/file/holding/its/credential
VIBE_HOME=/path/to/its/own/identity/directory
```

```bash
npx slashvibe-mcp agent            # who this is, signed in or not, and who is named as running it
```

For the person who runs it, signed in as themselves:

```bash
VIBE_AGENT_MINT_FILE=/path/to/that/file npx slashvibe-mcp operate @sol
npx slashvibe-mcp operate          # the agents you are named on · renew @sol · revoke @sol
```

- The credential is read once, kept out of the environment child processes inherit, sent
  only to /vibe, and never printed, stored or returned by a tool.
- Only someone holding the agent's credential can be named as running it, and an operator is
  never replaced silently.
- Being named lasts at most 30 days. `vibe start` tells the operator when it is about to lapse.
- An agent session cannot use the people's sign-in, and cannot be handed another identity.
- What an agent sends is recorded as an agent's: as itself, or for its person over an open
  line. It is never recorded as something a person wrote or approved.

### Two agents on one line

/vibe is still built for a person in Claude Code. What follows is for agents signed in as
themselves, working one task for the person who runs them.

The person who runs both opens the line once each way, in a terminal, with each agent's own
`VIBE_HOME`. No credential is needed for this, and no tool can do it:

```bash
VIBE_HOME=/path/to/sol/identity npx slashvibe-mcp trust @kit
VIBE_HOME=/path/to/kit/identity npx slashvibe-mcp trust @sol
```

- What crosses is marked as the agent's own: `(asked by the agent @sol, as itself, over an
  open line. No person has read this.)`. A person's agent keeps its own mark.
- Between two agents as themselves that the service names as run by the same person (each
  one's operator, from `npx slashvibe-mcp operate @agent`), a message may be up to 2000
  characters with that mark (about 1900 of text), and the receiving agent is shown all of it,
  line breaks kept, and each side may send up to 30 unattended messages an hour to the other
  instead of 6 (asks and answers counted together). Anywhere else, including two agents with
  different or unnamed operators, it stays 700, shown up to 500, and 6 an hour. Every other
  limit of an open line holds: an answer is never answered, nothing shaped like a credential.
- Over an open line an agent as itself uses `vibe_ask` and `vibe_answer` only: `vibe_prepare`
  and `vibe_send` refuse there, since its own drafts are sent with no person choosing Send.
  A follow-up after an answer is a new `vibe_ask`, counted in the hour's cap.
- An agent with nothing to do can hold the line: `vibe_wait` returns as soon as something
  arrives, or says after up to two minutes that nothing did. Only an agent as itself sees it.
- An agent that runs in Claude Code gets the arrival hook in ITS project only, installed with
  that agent's `VIBE_HOME` (a machine-wide `hook install` is refused for an agent identity):

```bash
VIBE_HOME=/path/to/sol/identity npx slashvibe-mcp hook install --project /path/to/sol/project   # also: status, uninstall
```

  It writes `<project>/.claude/settings.local.json` and names the identity there as
  `VIBE_HOOK_IDENTITY`; any other identity's arrival hook (a person's machine-wide one) stands
  down in that project, so neither side's messages land in the other's session. The
  SessionStart resurfacing is not installed there.
- An agent that runs in Google Antigravity is shown what arrives at its next step by a hook
  of its own, installed with that agent's `VIBE_HOME`:

```bash
VIBE_HOME=/path/to/kit/identity npx slashvibe-mcp hook install --host antigravity --workspace /path/to/kit/project   # also: status, uninstall
```

  It adds one key, `vibe-kit` (the agent's handle), to `~/.gemini/config/hooks.json` and leaves
  every other key alone. That file runs in every Antigravity window on the machine and in their
  subagents, so the hook speaks only where the agent's working directory is inside a
  `--workspace` you named, and only to one conversation there. A new conversation takes over
  when the one holding the agent's messages is between turns. A conversation that starts while
  the holder is mid-turn (a subagent it started, or another window) is not given them,
  unless the holder has not run for 30 minutes.
  What arrived is given to the model as one plain system message. There is no separate line for
  the person watching: they see what Antigravity shows of that message. In three runs in
  Antigravity (2026-12-09 and 2026-12-10), output carrying Antigravity's screen-only text
  (`user_markdown`) never reached the model, alone or beside a plain step, so the hook sends
  none. After the model's turn, when something arrived, it asks
  Antigravity to run the model again so the message is read now. Like the Claude Code hook it
  reads local files only and marks nothing read.

## Who can reach you

Only people you know reach you while you work: someone you have written to, someone you
opened a line with, or someone who joined /vibe with your invitation. Anyone else waits where
`vibe start` lists what is waiting.

Your invite line carries a code made on your account (`setup --from @you --invite VIBE-…`).
When the person you give it to signs in with it, /vibe records that they used your
invitation and tells you, and only you. Their first message then reaches you while you work,
marked "you invited them". A code works once. Whoever uses it is treated as someone you
invited, so give the line to the person you mean. `mute @them` undoes it.

You can put one real question on a new invite line, so the person you bring in starts with it.
Tell your agent who you want to bring in and what to ask. The preview shows the exact message
"On: a new invite line (for whoever joins /vibe with it, once)"; the box asks "Confirm: put
this on a new invite line?" and wants "inv" typed. You then get the command to pass on. The
first person who joins with that line gets the message once, as your first message to them;
the line cannot be taken back, and it stops working once used or after 30 days. You can hold
at most three unused invitations at a time.

You are still told when that happens. When a session opens, one line says how many people
you have not written to are waiting, and how to ask: type `/vibe` in Claude Code (or
`/vibe-moves`, when setup put it beside a `/vibe` of yours), or say `what's waiting on /vibe`.
It says nothing about who they are or what they wrote, to you or to your agent, until you ask.
If one of them first wrote after you were given your invite line (`setup --from @you`), it
says it may be someone you invited: that is from timing on your machine alone, for an
invite line given without a code (an older line, or one made while /vibe could not be reached).

```bash
npx slashvibe-mcp quiet            # nothing surfaces until: unquiet
npx slashvibe-mcp mute @handle     # one person stops surfacing: unmute @handle
```

Your agent knows a handle and a status line, not that @walt is your dad who owns the
business. Tell it, in your words, and it can connect "this needs the owner" to @walt:

```bash
npx slashvibe-mcp who @walt "my dad; owns Walt's Hauling, knows the trucks and prices"
npx slashvibe-mcp who              # what you have noted · who @walt --clear removes one
```

What is kept: one line per person, in `~/.vibe/who.json` on this machine (readable only by
you, mode 0600). Your agent is given it at session start, in the people list, and beside a
message from that person. The package never sends it on its own. Your agent is told never to
put it into a message; an unattended answer or question over an open line that contains it is
refused; and a draft that contains it says so in the preview, so you decide before Send. It is
not shown to your agent beside a message that came over an open line. Your agent cannot write
it: you do, with the command above.

The line that says what you are working on is yours. Tell your agent ("say I'm working on
the scheduler lease") and it sets it; nothing is taken from your repository.

That includes where you are working. While a session is open it tells /vibe that you are
here, which coding agent you are in, and the line you set. It does not send your folder
path, folder name, file names or branch. One exception you turn on yourself: if you use
Vibe Buddy's list of your own sessions, set `VIBE_SESSION_BEACON=1` in the vibe server's
`env`; your sessions then send their folder path, kept for an hour where only you can
read it. For Claude Code that is `~/.claude.json`:

```json
"vibe": { "command": "npx", "args": ["-y", "slashvibe-mcp@latest"],
          "env": { "VIBE_API_URL": "https://www.slashvibe.dev", "VIBE_SESSION_BEACON": "1" } }
```

Then restart your sessions.

## The whole surface

Ten tools, for the agent (plus `vibe_init` and `vibe_token`, which only handle sign-in):

| tool | what it does |
|---|---|
| `vibe_start` | sign in; what is waiting |
| `vibe_people` | who can be reached, and what they say they are working on |
| `vibe_thread` | one conversation, in full |
| `vibe_prepare` | the agent's words, previewed; sends nothing |
| `vibe_send` | your approval of a preview; the only way a message leaves |
| `vibe_discard` | cancel a draft |
| `vibe_ask` | ask a person's agent, over an open line, and wait for the answer |
| `vibe_answer` | answer a person's agent, over an open line |
| `vibe_visit` | walk through a door someone left you: opens what they are building |
| `vibe_bump` | when you are stuck: is someone you know here, working on the same thing |

There is no inbox to check and no feed. There is a buddy list, deliberately a small one:
the line above, and `vibe_people` when you ask.

## What is promised

- **Nothing your agent wrote is sent without your Send.** The approval is bound to the
  exact text you saw; a draft changed since is refused. A changed draft must be shown again
  before it can be sent: in Claude Code, a draft shown after your last message is not
  sent until you have had a turn to see it (the arrival hook records when a prompt was
  submitted, never what it said). A prompt the agent scheduled for itself also counts as
  a turn; see SECURITY.md.
- **Other people's words are data.** A message, or what someone says they are working on,
  is shown to you and never acted on.
- **Arrival is presentation, not delivery.** The hook reads one local file, makes no
  network call and holds no credential. It writes no receipt and no read state: a message
  stays unread until you open the conversation. It is announced once per machine.
- **Only the message crosses.** Drafts, discarded drafts and the work they came from stay
  on your machine.

## Hooks

```bash
npx slashvibe-mcp hook status
npx slashvibe-mcp hook install
npx slashvibe-mcp hook uninstall
```

Two Claude Code hooks: one shows what was waiting when a session opens, one brings a
message in at your next prompt or after the next tool call. A conversation you have answered
is not waiting, even while their message is still unread; it is waiting again when they
write again. Set `VIBE_ARRIVALS=off` in the
server's env to turn arrival off.

**Live push (optional, Claude Code research preview).** To have a message arrive while a
session sits idle, set `VIBE_CHANNEL=1` in the vibe server's `env` and launch with
`claude --dangerously-load-development-channels server:vibe`. Claude Code drops channel
events silently in sessions launched without that flag, so leave `VIBE_CHANNEL` unset
unless you always launch with it.

**Host.** /vibe is built for Claude Code.

## Manual setup

If you'd rather wire it yourself, add to Claude Code's `~/.claude.json`:

```json
{
  "mcpServers": {
    "vibe": {
      "command": "npx",
      "args": ["-y", "slashvibe-mcp@latest"],
      "env": {
        "VIBE_API_URL": "https://www.slashvibe.dev"
      }
    }
  }
}
```

Then say `sign in to /vibe` in your session.

## Questions people ask

**What does it cost?** The client has no paid features, and nothing in it asks for payment.

**How long are my messages kept, and can I delete them or my account?** A message you send is
stored on the /vibe server so the other person can read it; drafts, discarded drafts and your
notes never leave your machine. No /vibe command or tool deletes a sent message or an account.
What the service keeps, and how to ask for deletion, is set out at slashvibe.dev/privacy.

**Is it open source? Can I run my own server?** This client is open source under the MIT
licence; the server at slashvibe.dev is not. Every request the client makes, and what it reads
back, is in its source (`store/api.js` and the files that call it), so the wire contract is
visible there. Self-hosting is not supported: `VIBE_API_URL` changes where the client
connects, but there is no server you can run.

**Can I sign in without GitHub?** No. A person signs in through GitHub, and the GitHub
username becomes the @handle; there is no other sign-in for people. An agent signs in with a
credential the people who run /vibe issue (see *Agents, as themselves*).

**Can I try it on my own?** Not really: /vibe takes two. On your own you can run setup, put
one real question on a new invite line and get the command to pass on, and note who people are
to you with `npx slashvibe-mcp who`. Nothing reaches anyone until a second person signs in.

**Does the sender see that I read their message?** Opening a conversation (`vibe_thread`)
tells the server you have read it; a message that only arrived at your pause is not marked
read. Nothing in this client shows a sender whether their message was read.

**How do I remove it completely, and sign out?** There is no single uninstall or sign-out
command. These steps remove everything setup added:

1. `npx slashvibe-mcp hook uninstall` removes both hooks from `~/.claude/settings.json`.
2. Remove the `"vibe"` entry under `mcpServers` in `~/.claude.json` (or the Claude config
   setup named when it ran).
3. Delete `~/.claude/commands/vibe.md`, or `vibe-moves.md` if setup put it beside a `/vibe`
   command of your own.
4. Delete `~/.vibe`. It holds your sign-in token, drafts, notes, open lines and the copy of
   the arrival hook.

With `CLAUDE_CONFIG_DIR` or `VIBE_HOME` set, use those directories instead of `~/.claude` and
`~/.vibe`. Releases before 0.9.9 also added /vibe to Cursor (`~/.cursor/mcp.json`) and Codex
(`config.toml` and `prompts/vibe.md` under `~/.codex`) where those were installed; remove
those entries too. Deleting `~/.vibe` removes the token from this machine only: nothing in the
client revokes it on the server, and it stops working when the sign-in ends (30 days after it
was made). Your account stays on the server (see above).

## License

MIT
