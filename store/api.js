/**
 * API Store — Messages and presence via remote API
 *
 * Uses VIBE_API_URL environment variable
 * Uses HMAC-signed tokens for authentication
 * AIRC v0.1: Ed25519 message signing
 */

const https = require('https');
const http = require('http');
const { randomUUID } = require('crypto');
const config = require('../config');
const crypto = require('../crypto');
const authStore = require('../auth-store');

const API_URL = process.env.VIBE_API_URL || 'https://www.slashvibe.dev';

// Default timeout for API requests (10 seconds)
const REQUEST_TIMEOUT = 10000;

// Retry configuration
const MAX_RETRIES = 3;
const INITIAL_RETRY_DELAY = 500; // 500ms
const MAX_RETRY_DELAY = 5000; // 5 seconds

/**
 * Calculate exponential backoff delay with jitter
 * @param {number} attempt - Current attempt number (0-based)
 * @returns {number} Delay in milliseconds
 */
function getBackoffDelay(attempt) {
  const exponentialDelay = INITIAL_RETRY_DELAY * Math.pow(2, attempt);
  const jitter = Math.random() * 0.3 * exponentialDelay; // 0-30% jitter
  return Math.min(exponentialDelay + jitter, MAX_RETRY_DELAY);
}

/**
 * Sleep for a given duration
 * @param {number} ms - Milliseconds to sleep
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Force reload of config module to pick up auth changes
 * This clears the require cache and reloads the config from disk
 */
function reloadConfig() {
  try {
    // Clear the config module from require cache
    const configPath = require.resolve('../config');
    delete require.cache[configPath];
    // Re-require to get fresh module
    return require('../config');
  } catch (e) {
    console.error('[api] Failed to reload config:', e.message);
    return config;
  }
}

/**
 * Internal single request (no retries)
 */
function requestOnce(method, path, data = null, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, API_URL);
    const isHttps = url.protocol === 'https:';
    const client = isHttps ? https : http;
    const timeout = options.timeout || REQUEST_TIMEOUT;

    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'vibe-mcp/1.0'
    };

    // Add auth token: priority is explicit option > in-memory store > config file
    // authStore is the SOURCE OF TRUTH during runtime (immediate updates from OAuth)
    const token = options.token || authStore.getToken() || config.getAuthToken();
    if (token && options.auth !== false) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const reqOptions = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers,
      timeout
    };

    const req = client.request(reqOptions, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', async () => {
        // Handle non-2xx responses
        if (res.statusCode >= 400) {
          // 401 REFRESH: If unauthorized and haven't retried, try to recover
          // A bounded read (noRefresh) never refreshes or retries: a 401 is its answer.
          if (res.statusCode === 401 && !options._retried && !options.noRefresh && options.auth !== false) {
            console.error('[api] 401 received, attempting token refresh...');

            // First, reload config from disk (in case token was saved but not pushed to store)
            const freshConfig = reloadConfig();
            const diskToken = freshConfig.getAuthToken();

            // If disk has a different token, sync it to the auth store
            if (diskToken && diskToken !== authStore.getToken()) {
              console.error('[api] Found newer token on disk, syncing to auth store...');
              authStore.setToken(diskToken);
            }

            // Now check if we have a fresh token to retry with
            const freshToken = authStore.getToken() || diskToken;

            // Only retry if we got a different/new token
            if (freshToken && freshToken !== token) {
              console.error('[api] Found fresh token, retrying request...');
              try {
                const retryResult = await request(method, path, data, {
                  ...options,
                  token: freshToken,
                  _retried: true
                });
                resolve(retryResult);
                return;
              } catch (retryError) {
                console.error('[api] Retry failed:', retryError.message);
              }
            } else {
              console.error('[api] No fresh token found, not retrying');
            }
          }

          try {
            const parsed = JSON.parse(body);
            // Keep the server's human message: dropping it here turned every
            // remedy-carrying refusal (e.g. invalid_reply_target's "reply
            // target not found in this conversation") into a generic
            // "Failed to send message" downstream (#15 review).
            resolve({
              success: false,
              error: parsed.error || `HTTP ${res.statusCode}`,
              message: parsed.message || undefined,
              statusCode: res.statusCode,
            });
          } catch (e) {
            resolve({ success: false, error: `HTTP ${res.statusCode}`, statusCode: res.statusCode });
          }
          return;
        }

        try {
          resolve(JSON.parse(body));
        } catch (e) {
          resolve({ raw: body });
        }
      });
    });

    // Handle timeout
    req.on('timeout', () => {
      req.destroy();
      resolve({ success: false, error: 'Request timeout', timeout: true, retryable: true });
    });

    req.on('error', (e) => {
      resolve({ success: false, error: e.message, network: true, retryable: true });
    });

    if (data) {
      req.write(JSON.stringify(data));
    }
    req.end();
  });
}

/**
 * Make HTTP request with exponential backoff retry for transient failures
 */
async function request(method, path, data = null, options = {}) {
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const skipRetry = options._skipRetry || false;

  // Don't retry if explicitly disabled or already in a retry chain
  if (skipRetry || maxRetries === 0) {
    return requestOnce(method, path, data, options);
  }

  let lastResult;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    lastResult = await requestOnce(method, path, data, { ...options, _skipRetry: true });

    // Success or non-retryable error - return immediately
    if (!lastResult.retryable) {
      return lastResult;
    }

    // Don't retry on last attempt
    if (attempt < maxRetries) {
      const delay = getBackoffDelay(attempt);
      console.error(`[api] Retrying ${method} ${path} in ${Math.round(delay)}ms (attempt ${attempt + 1}/${maxRetries})`);
      await sleep(delay);
    }
  }

  // All retries exhausted
  console.error(`[api] All ${maxRetries} retries failed for ${method} ${path}`);
  return lastResult;
}

// ============ PRESENCE ============

// Use v2 API by default (Postgres-backed)
const USE_V2_PRESENCE = process.env.VIBE_PRESENCE_V1 !== 'true';

// Session ID for this MCP instance
let currentSessionId = null;

function setSessionId(sessionId) {
  currentSessionId = sessionId;
}

function getSessionId() {
  return currentSessionId;
}

async function registerSession(sessionId, handle, building = null, publicKey = null) {
  try {
    // Register session for presence - server generates sessionId and returns signed token
    // AIRC: Include public key for identity verification
    const registrationData = {
      action: 'register',
      username: handle
    };
    if (publicKey) {
      registrationData.publicKey = publicKey;
    }

    const result = await request('POST', '/api/presence', registrationData, { auth: false });  // Don't send token for registration (we don't have one yet)

    if (result.success && result.token) {
      // Use server-issued sessionId and token (not client-generated)
      currentSessionId = result.sessionId;

      // Save token for future authenticated requests (persist to shared config)
      config.saveAuthToken(result.token);

      console.error(`[vibe] Registered @${handle} with session ${result.sessionId}`);
    } else if (result.success) {
      // Fallback for servers that don't yet return tokens
      currentSessionId = sessionId;
      console.error(`[vibe] Registered @${handle} (legacy mode)`);
    }

    // The person's own line, to their profile, ONLY when they set one.
    //
    // This used to post `building: 'something cool'` whenever no line was given,
    // which is every time a session opens: an invented sentence about a real
    // person, sent in their name. Nothing is said for someone who said nothing.
    const said = typeof building === 'string' ? building.trim() : '';
    if (said) {
      try {
        const userData = { username: handle, building: said };
        if (publicKey) {
          userData.publicKey = publicKey;
        }
        await request('POST', '/api/users', userData, { auth: false });
      } catch (e) {
        // Non-fatal if the profile update fails
      }
    }

    return result;
  } catch (e) {
    console.error('Session registration failed:', e.message);
    return { success: false, error: e.message };
  }
}

async function heartbeat(handle, one_liner, context = null) {
  try {
    const endpoint = USE_V2_PRESENCE ? '/api/v2/presence' : '/api/presence';

    // NOTHING FROM THE WORKING DIRECTORY LEAVES BY DEFAULT.
    //
    // Until 0.9.5 every heartbeat (one every 30 seconds) carried the full
    // working directory path and its folder name. The platform kept the path
    // for an hour where only its owner could read it (Buddy's "My Sessions"),
    // and stored the folder name on the presence row, which it serves to
    // every signed-in person. The README said nothing is taken from your
    // repository. Now that is true: the folder name is never sent, and the
    // path is sent only when the person asked for it, for their own session
    // list (VIBE_SESSION_BEACON=1 in the server's env).
    const sessionId = config.getSessionId();
    const sessionBeacon = ['1', 'true'].includes(String(process.env.VIBE_SESSION_BEACON || '').toLowerCase());

    // Which coding agent hosts this session (claude-code / codex / cursor / …)
    // — from the MCP initialize handshake, env fingerprint fallback. Persisted
    // server-side as client_name, so presence can show and count distinct
    // agent types (the heterogeneous-sessions proof).
    const host = require('../host').getHost();

    // Build payload
    const payload = {
      workingOn: one_liner,
      source: 'mcp',
      clientName: host.agent,
      ...(host.version ? { clientVersion: host.version } : {}),
      ttl_seconds: 120,
      sessionId,
      // The person's own session list, only when they turned it on. The
      // platform derives the list's label from the path and keeps both where
      // only the owner can read them; `project` is deliberately never sent,
      // because that field is what lands on the presence row others can see.
      ...(sessionBeacon ? { cwd: process.cwd() } : {}),
    };

    // Fallback: if no token, send username (legacy support)
    if (!config.getAuthToken()) {
      payload.username = handle;
    }

    // Add context fields (v2 flattens these)
    if (context) {
      if (USE_V2_PRESENCE) {
        // v2: flat structure
        if (context.mood) payload.mood = context.mood;
        // `file` and `project` used to ride here. Nothing derived from the
        // working directory is sent as presence; see the note above.
        if (context.awayMessage) payload.awayMessage = context.awayMessage;
        if (context.sessionId) payload.sessionId = context.sessionId || sessionId;
        if (context.availableFor !== undefined) payload.availableFor = context.availableFor;
        if (context.model) payload.model = context.model;
      } else {
        // v1: nested context, minus anything derived from the working directory
        const { file: _file, project: _project, ...rest } = context;
        payload.context = rest;
      }
    }

    await request('POST', endpoint, payload);
  } catch (e) {
    console.error('Heartbeat failed:', e.message);
  }
}

async function getActiveUsersInner() {
  try {
    const endpoint = USE_V2_PRESENCE ? '/api/v2/presence' : '/api/presence';
    const result = await request('GET', endpoint);

    // request() RESOLVES on transport failure ({success:false, network:true}),
    // so without this the lists below are simply absent and a dead network maps
    // to a successful empty room. 401 is deliberately excluded: that is the
    // "signed out, here are public counts" path handled below, not a failure.
    if (result?.success === false && result.statusCode !== 401) {
      const err = new Error(result.error || 'presence request failed');
      err.code = result.network ? 'transport_failed' : `http_${result.statusCode || 'error'}`;
      throw err;
    }

    // Combine active + away, plus any AGENTS currently live in a room (e.g.
    // @coltrane hosting the cantina). Agents live in their own array; without
    // this a live agent host never reached the footer's live-room line.
    const liveAgents = (result.agents || []).filter(a => a.isLive && a.broadcastRoom);
    const users = [...(result.active || []), ...(result.away || []), ...liveAgents];

    // SIGNED OUT IS NOT AN EMPTY ROOM.
    //
    // When the caller has no valid credential the server answers `anonymous: true` with
    // empty lists and PUBLIC COUNTS — "2 people are here, sign in to see who". This
    // function used to return only the mapped array, so every caller saw `[]` and could
    // not tell the two apart. `vibe_who` rendered it as "Quiet right now — you're the
    // only one here", which is the most damaging sentence this product can say: the
    // entire promise is that other people are there, and a signed-out user was told the
    // room was dead. Observed on the Mac Studio 2026-08-01 with a token that had expired
    // 23 days earlier, while four people were actually online.
    //
    // Attached to the array rather than changing the return type because sixteen call
    // sites read this as a list. Callers that do not care are unaffected; callers that
    // render a claim about the room now have what they need to be honest.
    // Two shapes mean the same thing. v1 answers 200 with `anonymous: true` and public
    // COUNTS; v2 answers a hard 401 and no counts at all. Both are "we cannot see who is
    // here", and neither is "nobody is here" — so both must reach the caller as the same
    // fact, with counts present only when the server actually supplied them. Claiming
    // "0 people are here" because we lack a number would swap one false statement for
    // another.
    const unauthenticated = result?.anonymous === true || result?.statusCode === 401;

    // Map to normalized format (v2 uses 'handle', v1 uses 'username')
    const mappedUsers = users.map(u => ({
      handle: u.handle || u.username,
      one_liner: u.workingOn,
      lastSeen: new Date(u.lastSeen).getTime(),
      firstSeen: u.firstSeen ? new Date(u.firstSeen).getTime() : null,
      status: u.status,
      // Mood: v2 is flat, v1 is nested
      mood: u.mood || u.context?.mood || null,
      mood_inferred: u.mood_inferred || false,
      mood_reason: u.mood_reason || null,
      builderMode: u.builderMode || null,
      // Context sharing fields
      file: u.file || u.context?.file || null,
      branch: u.branch || u.context?.branch || null,
      repo: u.repo || u.context?.repo || null,
      error: u.error || u.context?.error || null,
      note: u.note || u.context?.note || null,
      // Away status
      awayMessage: u.awayMessage || u.context?.awayMessage || null,
      awayAt: u.awayAt || u.context?.awayAt || null,
      // v2 additions
      isLive: u.isLive || false,
      broadcastRoom: u.broadcastRoom || u.r || null, // room slug when live
      isAgent: u.isAgent || u.is_agent || false,
      // Who runs the agent — rendered as "(op: @handle)" so an agent is never
      // mistaken for its operator. Only meaningful alongside isAgent.
      operator: u.operator || null,
      // Presence texture (server-enriched): most-recent ship
      lastShip: u.lastShip || null
    }));


    // On the RETURNED array, not the intermediate `users` — they are different objects
    // and attaching to the wrong one is a silent no-op that reads as "the signal is not
    // there" rather than as a bug.
    Object.defineProperties(mappedUsers, {
      anonymous: { value: unauthenticated, enumerable: false },
      counts: { value: result?.counts || null, enumerable: false },
    });

    return mappedUsers;
  } catch (e) {
    console.error('Who failed:', e.message);
    const err = new Error(e?.message || 'presence read failed');
    err.code = e?.code || 'transport_failed';
    throw err;
  }
}

// The same outcome-preserving shape the inbox uses: flattening a failed
// presence read to [] made "0 others here" a claim nobody verified.
async function getActiveUsersResult() {
  try {
    const users = await getActiveUsersInner();
    if (!Array.isArray(users)) return { ok: false, users: [], error: 'malformed_response' };
    // Signed out is not an empty room either — the server told us it would not
    // say who is here. A caller rendering a count must not treat that as zero.
    //
    // The ARRAY ITSELF is returned, not a fresh []: it carries `anonymous` and
    // `counts` as non-enumerable properties, and who.js reads them to say "4
    // people are here, sign in to see who". Substituting a bare [] there turned
    // that back into "Quiet right now — you're the only one here", the exact
    // sentence those properties exist to prevent.
    if (users.anonymous) return { ok: false, users, error: 'unauthenticated' };
    return { ok: true, users };
  } catch (e) {
    return { ok: false, users: [], error: e?.code || 'transport_failed', message: e?.message };
  }
}

// Named callers keep the old shape: an empty list on failure, as before.
async function getActiveUsers() {
  return (await getActiveUsersResult()).users;
}

// ============ MESSAGES ============

// Use v2 API by default (Postgres-backed, cross-client sync)
const USE_V2_MESSAGES = process.env.VIBE_MESSAGES_V1 !== 'true';

async function sendMessage(from, to, body, type = 'dm', payload = null, options = {}) {
  try {
    let data;
    let endpoint = '/api/messages';
    // Generated once per logical store call, outside request()'s retry loop. Every
    // transport retry therefore carries the same key and cannot insert a second DM.
    const idempotencyKey = options.idempotencyKey || randomUUID();

    // V2 API: Uses Postgres, simpler payload
    const hasAuth = config.hasOAuth();
    console.error('[vibe] sendMessage check: USE_V2_MESSAGES=' + USE_V2_MESSAGES + ', hasOAuth=' + hasAuth);
    if (USE_V2_MESSAGES && hasAuth) {
      endpoint = '/api/v2/messages';
      data = {
        to,
        body: body || '',
        payload: payload || undefined,
        idempotency_key: idempotencyKey,
        reply_to: options.replyTo || undefined,  // Threaded reply support
        origin: options.origin || undefined,     // work-object lifecycle state
        // #392 approval digest: SHA-256 over "<stored recipient>\n<body>" as
        // previewed. The server refuses a send whose stored text or recipient
        // would differ. Absent → unchanged behaviour.
        approved_sha256: options.approvedSha256 || undefined,
      };
      console.error('[vibe] Sending message via v2 API (Postgres-backed) to:', to, 'body length:', (body || '').length);
    }
    // V1 with OAuth (server-side signing)
    else if (config.hasOAuth()) {
      // OAuth flow - server handles signing
      // Just send message data, server signs it
      data = { to, body: body || undefined, text: body };
      if (payload) data.payload = payload;

      console.error('[vibe] Sending message via OAuth (server-side signing)');
    } else {
      // LEGACY: Create signed message if we have a keypair
      const keypair = config.getKeypair();

      if (keypair) {
        // Full AIRC-compliant signed message
        data = crypto.createSignedMessage({
          from,
          to,
          body: body || undefined,
          payload: payload || undefined
        }, keypair.privateKey);

        // Also include 'text' for backward compat with current API
        if (body) data.text = body;
      } else {
        // No auth at all - legacy format (no signing)
        data = { from, to, text: body };
        if (payload) {
          data.payload = payload;
        }
      }
    }

    // Never log the request or the response here: both carry the message text,
    // and a host keeps an MCP server's stderr in its log files.
    const result = await request('POST', endpoint, data);

    // Handle auth errors
    if (!result.success && result.error?.includes('Authentication')) {
      console.error('[vibe] Auth failed for message. Sign in again: npx slashvibe-mcp setup');
      return { error: 'auth_failed', message: 'Authentication failed. Sign in again by running `npx slashvibe-mcp setup` in a terminal.' };
    }

    // Handle 401 — distinguish "never signed in" from "session expired".
    // Sending a DM requires GitHub OAuth; reads (presence/inbox) are open.
    // A misleading "expired" message here is a first-session papercut for the pilot.
    if (result.statusCode === 401) {
      if (!config.hasOAuth()) {
        console.error('[vibe] DM requires sign-in. Run: npx slashvibe-mcp setup');
        return {
          error: 'not_signed_in',
          message: "You're not signed in yet — sending a DM needs a /vibe identity. Run `npx slashvibe-mcp setup` in a terminal to sign in with GitHub (opens a browser), then try again.",
        };
      }
      console.error('[vibe] Auth expired. Run: npx slashvibe-mcp setup');
      return { error: 'auth_expired', message: 'Your /vibe session expired. Run `npx slashvibe-mcp setup` in a terminal to sign in again.' };
    }

    // Handle storage errors (KV write failed)
    if (!result.success && result.error === 'storage_error') {
      console.error('[vibe] Storage error:', result.details || result.message);
      return { error: 'storage_error', message: result.message || 'Failed to save message. Please try again.' };
    }

    // Handle other errors
    if (!result.success && result.error) {
      console.error('[vibe] Send error:', result.error, result.message);
      return { error: result.error, message: result.message || 'Failed to send message.' };
    }

    // Delivered only on a real success: success === true, or the stored
    // message itself. A 200 whose body was not JSON comes back from
    // requestOnce as { raw }, and { success: false } with no error string
    // names no failure; both used to fall through to "Sent" with no receipt.
    // The write may still have happened, so this is an uncertain failure,
    // never a definite one (tools/deliver.js keeps it out of DEFINITE).
    const delivered = result.success === true || Boolean(result.message && typeof result.message === 'object');
    if (!delivered) {
      console.error('[vibe] Send reply unreadable; outcome unknown.');
      return {
        error: 'unconfirmed_response',
        message: "/vibe answered, but its reply could not be read, so it is not known whether the message was stored. It may or may not have reached them.",
      };
    }

    // Emit list_changed notification for successful message send
    // This allows other Claude Code instances to see the new message instantly
    if (global.vibeNotifier) {
      global.vibeNotifier.emitImmediate(); // Immediate for DMs
    }

    // A success with no message body must still come back truthy — callers read
    // a falsy return as "nothing was delivered".
    // The server's explicit receipt fields (storedLength, serverTimestamp) ride
    // along so the tool can show what was actually stored — the Stage-0 brief
    // truncation went unnoticed for a day because success carried no receipt.
    if (result.message && typeof result.message === 'object') {
      return {
        ...result.message,
        storedLength: result.storedLength ?? result.message.storedLength ?? null,
        serverTimestamp: result.serverTimestamp ?? result.message.created_at ?? null,
      };
    }
    return result.message || { success: true };
  } catch (e) {
    // This returned null, which dm/reply could not tell apart from success — a
    // dead network produced "Sent to @x". Failure is a first-class shape: an
    // error code and a message that names the one useful next action.
    console.error('Send failed:', e.message);
    return {
      error: 'transport_failed',
      message: "That didn't send — the connection dropped mid-request. Nothing was delivered. Worth one retry.",
    };
  }
}

/**
 * The inbox, and whether it was actually read.
 *
 * getInbox() swallows transport failures into [] for its many callers, which
 * makes "no threads" and "could not ask" the same value — and a caller that
 * renders a claim from that (vibe_start did) states a fact nobody has
 * (review P1). This is the same call with the outcome kept:
 *   { ok: true,  threads }  the server answered
 *   { ok: false, threads: [], error }  nobody answered, or the API refused
 */
async function getInboxResult(handle) {
  try {
    const threads = await getInboxInner(handle);
    return Array.isArray(threads) ? { ok: true, threads } : { ok: false, threads: [], error: 'malformed_response' };
  } catch (e) {
    return { ok: false, threads: [], error: e?.code || 'transport_failed', message: e?.message };
  }
}

async function getInbox(handle) {
  return (await getInboxResult(handle)).threads;
}

async function getInboxInner(handle) {
  try {
    // V2: Use threads endpoint (Postgres-backed, cross-client sync)
    if (USE_V2_MESSAGES) {
      const result = await request('GET', '/api/v2/threads');

      if (result.success === false) {
        console.error('[getInbox] V2 API error:', result.error);
        // Fall back to v1
        return getInboxV1(handle);
      }

      // Map v2 response to expected format
      return (result.threads || []).map(t => ({
        handle: t.with,
        thread_id: t.id,
        messages: [],  // Not loaded until thread is opened
        unread: t.unread || 0,
        lastMessage: t.last_message?.body,
        lastMessageId: t.last_message?.id || null,
        lastFrom: t.last_message?.from || null,
        // Actor metadata of the newest message, as served (#272: server-owned).
        // Drafting tools use it so an agent is never suggested as a person.
        lastActorKind: t.last_message?.actor?.kind || null,
        // What the newest message replies to, when the service serves it on
        // the thread list (not verified on production as of 2026-12-12; absent
        // reads as null). Lets an arrived answer be paired with ITS question.
        lastReplyTo: (t.last_message?.reply_to && (t.last_message.reply_to.id || (typeof t.last_message.reply_to === 'string' ? t.last_message.reply_to : null))) || null,
        muted: t.preferences?.muted || false,
        // Served for the caller only: this person redeemed an invitation the
        // caller gave out. Absent on older platforms, which reads as false.
        invitedByYou: t.invited_by_you === true,
        lastTimestamp: t.last_message?.created_at ? new Date(t.last_message.created_at).getTime() : null
      }));
    }

    // V1 fallback
    return getInboxV1(handle);
  } catch (e) {
    // Rethrow: getInboxResult owns the outcome now, and getInbox() still
    // presents [] to every caller that only wants the list.
    console.error('Inbox failed:', e.message);
    throw e;
  }
}

// V1 inbox implementation (now handles V2 format since /api/messages returns V2)
async function getInboxV1(handle) {
  try {
    // /api/messages now returns V2 format: { threads, total_unread }
    const result = await request('GET', `/api/messages?user=${handle}`);

    // An API-level refusal (auth failure, server error) is a FAILED read, not
    // an empty inbox. Returning [] here made "the server said no" and "you
    // have no threads" the same value — the same swallow the transport path
    // had, one layer down (review P1).
    if (result.success === false) {
      console.error('[getInbox] API error:', result.error, result.message);
      const err = new Error(result.message || result.error || 'inbox_refused');
      err.code = result.error || 'inbox_refused';
      throw err;
    }

    // V2 format: map threads to expected format
    if (result.threads) {
      return result.threads.map(t => ({
        handle: t.with,
        thread_id: t.id,
        messages: [],
        unread: t.unread || 0,
        lastMessage: t.last_message?.body,
        // The stable id + author of the newest message — what a reply MUST
        // name explicitly (first-five-minutes repair: no guessed targets).
        lastMessageId: t.last_message?.id || null,
        lastFrom: t.last_message?.from || null,
        // Actor metadata of the newest message, as served (#272: server-owned).
        // Drafting tools use it so an agent is never suggested as a person.
        lastActorKind: t.last_message?.actor?.kind || null,
        // What the newest message replies to, when the service serves it on
        // the thread list (not verified on production as of 2026-12-12; absent
        // reads as null). Lets an arrived answer be paired with ITS question.
        lastReplyTo: (t.last_message?.reply_to && (t.last_message.reply_to.id || (typeof t.last_message.reply_to === 'string' ? t.last_message.reply_to : null))) || null,
        invitedByYou: t.invited_by_you === true,
        lastTimestamp: t.last_message?.created_at ? new Date(t.last_message.created_at).getTime() : null
      }));
    }

    // Legacy V1 format (bySender) - kept for backwards compatibility
    const bySender = result.bySender || {};
    return Object.entries(bySender).map(([sender, messages]) => ({
      handle: sender,
      messages: messages.map(m => ({
        from: m.from,
        body: m.text,
        timestamp: new Date(m.createdAt).getTime(),
        read: m.read
      })),
      unread: messages.filter(m => !m.read).length,
      lastMessage: messages[0]?.text,
      lastTimestamp: new Date(messages[0]?.createdAt).getTime()
    }));
  } catch (e) {
    console.error('Inbox v1 failed:', e.message);
    throw e;
  }
}

async function getUnreadCount(handle) {
  try {
    // V2: Get from threads endpoint
    if (USE_V2_MESSAGES) {
      const result = await request('GET', '/api/v2/threads');
      if (result.success !== false) {
        return result.total_unread || 0;
      }
    }

    // V1 fallback
    const result = await request('GET', `/api/messages?user=${handle}`);
    return result.unread || 0;
  } catch (e) {
    return 0;
  }
}

// Get raw inbox messages (for notification checks)
// V2: Fetches threads and constructs message objects from unread threads
// Read state is synced via Postgres cursors, so if you read on iOS it's reflected here
async function getRawInbox(handle) {
  try {
    // V2: Get threads with unread counts (read state synced via Postgres)
    const result = await request('GET', `/api/messages?user=${handle}`);

    // V2 format: { threads, total_unread }
    const threads = result.threads || [];

    // Transform threads with unread messages into message-like objects
    // for compatibility with notification system
    const me = String(handle || '').toLowerCase();
    const isMine = (m) => String(m?.from || '').toLowerCase() === me;

    // "Waiting" means THEIR words, and only words nobody has answered yet.
    // Replying does not mark anything read (seeing is not reading), so a
    // conversation the person has answered can still hold an unread message
    // of theirs. That message is not waiting: the newest word in the
    // conversation is the person's own, however it was sent (a draft they
    // approved, their agent over an open line, the terminal). Showing it as
    // "1 message waiting" made the next session offer to answer it again
    // (lab 2026-11-20, p01 in two runs). When they write again, their new
    // message is the newest, and the conversation is waiting again.
    // (Before this, the tail of the thread was read for their newest message,
    // so the person's own reply was never shown as theirs: 2026-09-02.)
    const unreadMessages = [];
    threads.forEach((thread) => {
      if (!(thread.unread > 0) || !thread.last_message) return;
      const waiting = thread.last_message;
      if (isMine(waiting)) return; // answered: their word is not the last one
      unreadMessages.push({
        id: waiting.id,
        from: waiting.from,
        to: handle,
        text: waiting.body,
        body: waiting.body,
        createdAt: waiting.created_at,
        read: false, // If it's in unread threads, it's unread
        thread_id: thread.id,
        unread_count: thread.unread,
        // The caller invited this person (served for the caller only; absent = false).
        invitedByYou: thread.invited_by_you === true,
        // As served (#272): an agent's message is never taken for a person's reply.
        actorKind: waiting.actor?.kind || null,
      });
    });

    return unreadMessages;
  } catch (e) {
    console.error('[getRawInbox] Error:', e.message);
    return [];
  }
}

async function getThreadWithRequest(makeRequest, myHandle, theirHandle) {
  const result = await makeRequest(
    'GET',
    `/api/messages?user=${encodeURIComponent(myHandle)}&with=${encodeURIComponent(theirHandle)}&limit=200`,
    null
  );

  if (result.success === false) {
    throw new Error(result.message || result.error || 'Thread request failed');
  }

  // The proxy accepts both its current snake_case response and the legacy row
  // names used by older deployments. Keep the array contract for callers while
  // carrying response metadata alongside it for a lookup-free read PATCH.
  const rows = result.messages || result.thread;
  // A reply with no message list (a non-JSON body arrives as { raw }) is not
  // an empty conversation. Callers keep their array; the ones that must tell
  // "nothing there" from "could not read" check readFailed (presence.js).
  if (!Array.isArray(rows)) return failedThread();
  const messages = rows.map(m => ({
    id: m.id || null,
    from: m.from,
    isAgent: m.isAgent || m.is_agent || false,
    // The service's actor kind for this message (#272), when served: what a
    // line's agent-as-itself mark is checked against (line.js boundSelf).
    actorKind: (m.actor && typeof m.actor.kind === 'string') ? m.actor.kind : null,
    body: m.body ?? m.text,
    // Reply linkage — served by the API since the v2 thread read; this mapper
    // silently dropped it, which is why no surface could render "in reply to".
    // Server contract: { id, from, text≤200 } when the parent is in the SAME
    // thread and not deleted; { id, from: null, text: null } when the stored
    // link's parent cannot be served (deleted/foreign) — render that as
    // "replying to an unavailable message", never guess; null when unlinked.
    reply_to: m.reply_to || null,
    payload: m.payload || null,
    source_client: m.source_client || null,
    timestamp: new Date(m.created_at || m.createdAt).getTime(),
    direction: m.direction || (m.from === myHandle ? 'sent' : 'received'),
    readByThem: m.read_by_them || false,
  }));
  messages._threadId = result.thread_id || null;
  messages._lastMessageId = result.last_message_id || rows.at(-1)?.id || null;
  messages._theirReadCursor = result.their_read_cursor || null;
  return messages;
}

/** An empty thread that says it is empty because the read failed. */
function failedThread() {
  const empty = [];
  Object.defineProperty(empty, 'readFailed', { value: true, enumerable: false });
  return empty;
}

async function getThread(myHandle, theirHandle) {
  try {
    return await getThreadWithRequest(request, myHandle, theirHandle);
  } catch (e) {
    console.error('Thread failed:', e.message);
    return failedThread();
  }
}

/**
 * The conversation, read once with a short timeout and no retry, for a
 * caller that must not be slowed by it (vibe_prepare's "already said"). A
 * read only: nothing is marked read. Failure is a readFailed empty list.
 */
async function getThreadBounded(myHandle, theirHandle, { timeoutMs = 1500 } = {}) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(failedThread()), timeoutMs + 250); timer.unref?.(); });
  try {
    return await Promise.race([getThreadWithRequest((m, p, d) => requestOnce(m, p, d, { timeout: timeoutMs, noRefresh: true }), myHandle, theirHandle), late]);
  } catch (e) {
    return failedThread();
  } finally { clearTimeout(timer); }
}

async function markThreadReadWithRequest(
  makeRequest,
  myHandle,
  theirHandle,
  lastMessageId = null,
  threadId = null
) {
  // V2: Explicit mark read via PATCH. The server requires last_read_id, so when
  // a caller lacks direct-response metadata, preserve the existing thread-list
  // fallback. Callers that already know the IDs must never pay for that lookup.
  if (USE_V2_MESSAGES) {
    try {
      let resolvedThreadId = threadId;
      let resolvedReadId = lastMessageId;

      if (!resolvedThreadId) {
        const threadsResult = await makeRequest('GET', '/api/v2/threads', null);
        if (threadsResult.success !== false) {
          const thread = (threadsResult.threads || []).find(t =>
            t.with?.toLowerCase() === theirHandle.toLowerCase()
          );
          resolvedThreadId = thread?.id || null;
          resolvedReadId = resolvedReadId || thread?.last_message?.id || null;
        }
      }

      if (resolvedThreadId && resolvedReadId) {
        await makeRequest('PATCH', `/api/v2/threads/${resolvedThreadId}/read`, {
          last_read_id: resolvedReadId,
          client: 'terminal'
        });
      }
    } catch (e) {
      console.error('[markThreadRead] V2 error:', e.message);
    }
  }

  // V1: No-op - Backend automatically marks messages as read when getThread() is called
  // See: api/messages.js thread endpoint (GET /api/messages?user=X&with=Y)
}

async function markThreadRead(myHandle, theirHandle, lastMessageId = null, threadId = null) {
  return markThreadReadWithRequest(
    request,
    myHandle,
    theirHandle,
    lastMessageId,
    threadId
  );
}

// ============ CONSENT ============

// ============ STATS ============

// ============ INVITES ============

/**
 * POST /api/invites — a held message for someone not on /vibe yet (a
 * thought-bearing invitation named for one GitHub login). Sent ONCE, never
 * retried here: the route has no idempotency key, so a transport retry after
 * a lost response could mint a second invitation. The caller decides what an
 * unanswered request means. `body.dry_run: true` is the platform's
 * side-effect-free preview of the same request.
 */
async function createInvite(body) {
  return request('POST', '/api/invites', body, { maxRetries: 0 });
}

/** GET /api/invites/my — the person's own invitation codes (their credential only). */
async function listMyInvites() {
  return request('GET', '/api/invites/my', null, { maxRetries: 0 });
}

// ============ AUTH ============

/**
 * Verify an auth token with the server
 * @param {string} token - JWT token from GitHub OAuth
 * @returns {Promise<{valid: boolean, definitive: boolean, handle?: string, error?: string}>}
 *   `definitive` is true only when the server actually answered. Callers deciding
 *   whether to DISCARD a session must check it: unreachable is not invalid.
 */
async function verifyAuthToken(token) {
  try {
    const result = await request('POST', '/api/auth/verify', {}, { token, auth: true });

    if (result.valid) {
      return {
        valid: true,
        definitive: true,
        handle: result.handle,
        userId: result.userId,
        github: result.github,
        expiresAt: result.expiresAt
      };
    }

    // The server answered and said no — a fact about the token.
    return {
      valid: false,
      definitive: true,
      error: result.error || 'Token verification failed'
    };
  } catch (e) {
    // No verdict was reached.
    return {
      valid: false,
      definitive: false,
      error: e.message
    };
  }
}

// ============ HELPERS ============

function formatTimeAgo(timestamp) {
  if (timestamp === undefined || timestamp === null || isNaN(timestamp)) return 'unknown';

  // Display only: a lab run may make its days real (labclock.js, loopback only).
  const labclock = require('../labclock');
  const now = labclock.now();
  const seconds = Math.floor((now - labclock.at(typeof timestamp === 'string' ? Number(timestamp) : timestamp)) / 1000);

  if (seconds < 0 || isNaN(seconds)) return 'unknown';
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

// ============ AWAY STATUS ============

// Local cache for away status (also sent to server via heartbeat)
let awayStatusCache = null;

// ============ ONBOARDING ============

// ============ ARTIFACTS ============

/**
 * The people list (opt-in discovery, platform#345). Two contained calls:
 * flip your OWN listed flag, and read the people who chose to be findable.
 * Nothing here ranks, recommends, or lists anyone automatically.
 */

/**
 * Who a handle IS, from the served identity (#384: seven public fields, no
 * credentials). Drafting tools use `kind` so an agent that wrote you is
 * never suggested as a person — the thread list does not carry actor
 * metadata yet. Returns 'human' | 'agent' | 'automated' | null (unknown).
 */
const identityKindCache = new Map();
async function getIdentityKind(handle) {
  const h = String(handle || '').replace(/^@+/, '').toLowerCase();
  if (!h) return null;
  if (identityKindCache.has(h)) return identityKindCache.get(h);
  let kind = null;
  try {
    const r = await request('GET', `/api/identity/${encodeURIComponent(h)}`);
    const k = r && (r.kind || (r.identity && r.identity.kind) || (r.data && r.data.kind));
    if (k === 'human' || k === 'agent' || k === 'automated') kind = k;
  } catch (e) { kind = null; }
  identityKindCache.set(h, kind);
  return kind;
}

module.exports = {
  // Session and presence
  registerSession,
  setSessionId,
  getSessionId,
  heartbeat,
  getActiveUsers,
  getActiveUsersResult,
  getIdentityKind,

  // Messages
  sendMessage,
  getInbox,
  getInboxResult,
  getRawInbox,
  getUnreadCount,
  getThread,
  getThreadBounded,
  markThreadRead,
  formatTimeAgo,

  // Auth
  verifyAuthToken,

  // Invites (a held message for someone not on /vibe yet)
  createInvite,
  listMyInvites,

  // Hermetic request-count tests for the named-thread fast path.
  _testing: { getThreadWithRequest, markThreadReadWithRequest },
};
