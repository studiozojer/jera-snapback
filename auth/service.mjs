import { TokenRefreshError, TokenRevokedError } from '@atproto/oauth-client-node';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { archiveHandler } from './archive.mjs';
import { DAY, deviceSessions } from './device-sessions.mjs';
import { postScope, hasPostScope, publishBluesky } from './bluesky.mjs';
import { createRecordHandler } from './records.mjs';

const ttl = 10 * 60_000;
const nonce = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('base64url');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const validNonce = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
export const validDid = value => typeof value === 'string' && /^did:(plc:[a-z2-7]{24}|web:[A-Za-z0-9._:%-]+)$/.test(value);
function fail(message = 'Sign-in expired or could not be verified. Start again.', status = 400) { throw Object.assign(new Error(message), { status, jeraSafe: true }); }
function cookie(req, name) { return (req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`))?.slice(name.length + 1); }
async function body(req, maxBytes = 4096) {
  if (!req.headers['content-type']?.startsWith('application/json')) fail('Expected JSON.', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) fail('Request too large.', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('Invalid JSON.'); }
}
function json(res, status, value) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); }

export function createHandler({ client, store, publicOrigin, callbacks, snapbackOrigin, serviceToken, searchAccounts, profile = 'jera', fetcher = fetch }) {
  const archive = archiveHandler({ snapbackOrigin, serviceToken, fetcher });
  const limits = new Map();
  async function upstream(path, token, payload) {
    const reply = await fetcher(`${snapbackOrigin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
    const data = await reply.json();
    if (!reply.ok || data.denied) fail('The session could not be verified.', reply.status === 401 ? 401 : 503);
    return data;
  }
  async function check(token) {
    if (!token) fail('Sign in again.', 401);
    const { data } = await upstream('/q/currentIdentity', token, { args: {} });
    const did = data?.did;
    if (!validDid(did)) {
      if (profile === 'jera') fail('Could not verify the account identity. Try again.', 503);
      fail('Sign in with your ATproto account.', 401);
    }
    // Force a refresh to observe revocation on restore/renewal. Transport errors
    // preserve the local session; only definite loss of OAuth authority revokes it.
    try { await client.restore(did, true); }
    catch (error) {
      if (error instanceof TokenRefreshError || error instanceof TokenRevokedError) {
        await upstream('/auth/revoke', serviceToken, { principal: did });
        fail('Account authorization ended. Sign in again.', 401);
      }
      fail('Could not check account authorization. Try again when connected.', 503);
    }
    return did;
  }
  async function mint(did, days) {
    const { session } = await upstream('/auth/session', serviceToken, { principal: did, kind: 'account', days });
    if (session?.principal !== did) fail('Unexpected account binding.', 502);
    return session;
  }
  // Only the regular Kairōs native callback can opt in. Keep existing web,
  // Beta and other identity clients on their own session policies.
  const kairosPhone = 'solar.kairos.exact:/oauth';
  const phoneEnabled = profile === 'kairos' && callbacks.includes(kairosPhone);
  const deviceEnabled = profile === 'jera' || phoneEnabled;
  const devices = deviceSessions({ store, upstream, check, fail });
  function postingGrantKey(token) {
    // A remembered installation keeps consent across rotations, including when
    // its former bearer expired while the phone was asleep.
    const deviceKey = devices.keyForAccess(token);
    return deviceKey ? 'device:' + deviceKey : digest(token);
  }
  const records = createRecordHandler({ authenticate: check, snapbackOrigin, serviceToken, fetcher });
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    const url = new URL(req.url, publicOrigin);
    const origin = req.headers.origin;
    const allowedOrigins = new Set([publicOrigin, ...callbacks.filter(c => c.startsWith('http')).map(c => new URL(c).origin)]);
    if (origin && !allowedOrigins.has(origin)) return json(res, 403, { denied: { code: 'E_ORIGIN', message: 'Origin not allowed.' } });
    if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST'); res.writeHead(204); return res.end();
    }
    try {
      if (req.method === 'POST' && url.pathname === '/m/archive') {
        const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
        if (!token) fail('Sign in again.', 401);
        return json(res, 200, await archive(token, await body(req, 8192)));
      }
      if (req.method === 'POST' && ['/oauth/posting-status', '/records/bluesky'].includes(url.pathname)) {
        if (profile !== 'jera') fail('Not found.', 404);
        const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
        const did = await check(bearer);
        const input = await body(req, 24000);
        if (input?.did !== did) fail('The posting account changed.', 403);
        const enabledHere = store.get('bluesky-grant', postingGrantKey(bearer)) === did;
        const session = enabledHere ? await client.restore(did) : null;
        const enabled = Boolean(session && await hasPostScope(session, did));
        if (url.pathname === '/oauth/posting-status') return json(res, 200, { did, enabled });
        if (!enabled) fail('Authorize Bluesky posting for this account.', 403);
        return json(res, 200, await publishBluesky(store, session, input));
      }
      if (url.pathname.startsWith('/records/')) return await records(req, res);
      if (req.method === 'POST' && url.pathname === '/oauth/accounts') {
        const peer = req.headers['x-forwarded-for'] ?? req.socket.remoteAddress;
        const now = Date.now(), key = `search:${peer}`;
        for (const [id, entry] of limits) if (entry.until <= now) limits.delete(id);
        const limit = limits.get(key) ?? { count: 0, until: now + 60000 };
        if (++limit.count > 120 || limits.size > 4096) fail('Search is busy. Enter your full handle or try again shortly.', 429);
        limits.set(key, limit);
        const { query } = await body(req);
        if (typeof query !== 'string' || query.length > 253) fail('Enter a name or handle.', 400);
        return json(res, 200, searchAccounts ? await searchAccounts(query) : { query, items: [], available: false, complete: false });
      }
      if (req.method === 'GET' && url.pathname === '/oauth/client-metadata.json') return json(res, 200, client.clientMetadata);
      if (req.method === 'GET' && url.pathname === '/oauth/jwks.json') return json(res, 200, client.jwks);
      if (req.method === 'GET' && url.pathname === '/oauth/health') return json(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/oauth/start') {
        // This service is loopback-only behind Caddy, which replaces this header.
        const peer = req.headers['x-forwarded-for'] ?? req.socket.remoteAddress;
        const now = Date.now();
        for (const [key, entry] of limits) if (entry.until <= now) limits.delete(key);
        const limit = limits.get(peer) ?? { count: 0, until: now + 60000 };
        if (++limit.count > 20 || limits.size > 4096) fail('Too many sign-in attempts. Try again shortly.', 429);
        limits.set(peer, limit);
        const handle = (url.searchParams.get('handle') ?? '').trim().replace(/^@/, '');
        const state = url.searchParams.get('state'), challenge = url.searchParams.get('challenge'), callback = url.searchParams.get('callback');
        if (!validNonce(state) || !validNonce(challenge) || !callbacks.includes(callback)) fail();
        // A new account has no handle to resolve yet. Only the Kairōs profile
        // can start registration, and the client never supplies a provider URL.
        const creating = url.searchParams.get('purpose') === 'create';
        if (creating && (profile !== 'kairos' || url.searchParams.has('handle') || url.searchParams.getAll('purpose').length !== 1)) fail();
        if (!creating && !validDid(handle) && !/^(?=.{3,253}$)[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(handle)) fail('Enter your full ATproto handle or DID.');
        const posting = url.searchParams.get('purpose') === 'bluesky';
        if (posting && profile !== 'jera') fail('Posting is unavailable for this application.', 403);
        if (posting && !validDid(handle)) fail('Expected a verified account DID.');
        const postingDid = posting ? handle : undefined;
        const browser = nonce();
        if (!store.insert('flow', state, { challenge, callback, postingDid, browser: digest(browser), phase: 'authorizing' }, ttl)) fail();
        // select_account requires an existing provider session and rejects first-time browsers.
        const authorization = creating
          ? await client.authorize('https://kairos.solar', { state, scope: 'atproto', prompt: 'create' })
          : await client.authorize(handle, { state, scope: posting ? `atproto ${postScope}` : 'atproto', prompt: 'consent' });
        res.setHeader('Set-Cookie', `${profile}_${state}=${browser}; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=600${publicOrigin.startsWith('https:') ? '; Secure' : ''}`);
        res.writeHead(302, { location: authorization.toString() }); return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/oauth/callback') {
        const { session, state } = await client.callback(url.searchParams);
        const flow = store.get('flow', state);
        if (!flow || flow.phase !== 'authorizing' || !equal(flow.browser, digest(cookie(req, `${profile}_${state}`) ?? '')) || !validDid(session.did)) fail();
        if (flow.postingDid && flow.postingDid !== session.did) fail('Authorize the same account you use in Jera.', 403);
        const code = nonce();
        store.set('flow', state, { ...flow, phase: 'complete', did: session.did, code: digest(code) }, 60000);
        const back = new URL(flow.callback); back.searchParams.set('state', state); back.searchParams.set('code', code);
        res.setHeader('Set-Cookie', `${profile}_${state}=; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=0${publicOrigin.startsWith('https:') ? '; Secure' : ''}`);
        res.writeHead(302, { location: back.toString() }); return res.end();
      }
      if (req.method === 'POST' && url.pathname === '/oauth/exchange') {
        const { state, code, verifier, rememberDevice } = await body(req);
        if (![state, code, verifier].every(validNonce)) fail();
        const flow = store.get('flow', state);
        if (!flow || flow.phase !== 'complete' || !equal(flow.code, digest(code)) || !equal(flow.challenge, digest(verifier))) fail();
        // No await between read and consume: concurrent requests cannot both mint.
        store.del('flow', state);
        if (flow.postingDid) {
          const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
          const did = await check(bearer);
          if (did !== flow.did || did !== flow.postingDid || !await hasPostScope(await client.restore(did), did))
            fail('Posting permission was not granted for this account.', 403);
          const key = postingGrantKey(bearer);
          store.set('bluesky-grant', key, did, key.startsWith('device:') ? 90 * DAY : undefined);
          return json(res, 200, { did, enabled: true });
        }
        if (rememberDevice === true && profile === 'jera') {
          const platform = flow.callback === 'studio.zojer.jera.exact:/oauth' ? 'ios' : 'web';
          return json(res, 200, await devices.enroll(flow.did, platform, mint));
        }
        // The SDK verifies the handle in both directions. It is a label only.
        // A slow or missing label must never prevent a verified sign-in.
        if (profile === 'kairos') {
          let handle = '';
          try {
            const info = await client.identityResolver.resolve(flow.did, {signal: AbortSignal.timeout(1500)});
            if (info.did === flow.did && info.handle && info.handle !== 'handle.invalid') handle = info.handle;
          } catch { /* A DID without a current handle is still a valid principal. */ }
          if (rememberDevice === true && phoneEnabled && flow.callback === kairosPhone)
            return json(res, 200, { ...await devices.enroll(flow.did, 'ios', mint), handle });
          return json(res, 200, { session: await mint(flow.did, 1), handle });
        }
        return json(res, 200, { session: await mint(flow.did, 1) });
      }
      if (req.method === 'POST' && deviceEnabled && ['/oauth/device/session', '/oauth/device/logout'].includes(url.pathname)) {
        const credential = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
        if (url.pathname === '/oauth/device/session') return json(res, 200, await devices.resume(credential, mint));
        await devices.end(credential);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && ['/oauth/check', '/auth/refresh'].includes(url.pathname)) {
        const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
        if (deviceEnabled && url.pathname === '/auth/refresh' && devices.managed(token)) fail('Renew through the remembered device.', 403);
        const did = await check(token);
        if (url.pathname === '/oauth/check') return json(res, 200, { did });
        const renewed = await upstream('/auth/refresh', token, {});
        if (profile === 'jera' && renewed.session?.principal === did && renewed.session.token && store.get('bluesky-grant', digest(token)) === did) {
          store.del('bluesky-grant', digest(token));
          store.set('bluesky-grant', digest(renewed.session.token), did);
        }
        return json(res, 200, renewed);
      }
      return json(res, 404, { denied: { code: 'E_NOT_FOUND', message: 'Not found.' } });
    } catch (error) {
      // OAuth errors can contain credentials/callbacks: never log their raw value.
      if (!error.jeraSafe) console.error('Authorization failure', JSON.stringify({ type: error.constructor?.name, cause: error.cause?.constructor?.name, code: error.error, causeCode: error.cause?.error, issues: error.issues?.map(i => ({ path: i.path, code: i.code })) }));
      const status = error.jeraSafe === true ? error.status : 400;
      return json(res, status, { denied: { code: status === 401 ? 'E_AUTH' : status === 403 ? 'E_PERMISSION' : status === 422 ? 'E_POST_TEXT' : 'E_SIGN_IN', message: error.jeraSafe === true ? error.message : 'Account authorization did not complete. Close this window and try again.' } });
    }
  };
}
