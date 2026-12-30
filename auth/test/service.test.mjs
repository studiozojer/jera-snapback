import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { TokenRevokedError } from '@atproto/oauth-client-node';
import { AuthStore } from '../store.mjs';
import { createHandler, digest } from '../service.mjs';

const token = () => randomBytes(32).toString('base64url');
const did = 'did:plc:abcdefghijklmnopqrstuvwx';
const callback = 'studio.zojer.jera.exact:/oauth';

// Stub only the already-verified OAuth boundary. These tests do not prove real
// PDS authorization; they exercise Jera's handoff and session custody over HTTP.
async function fixture(t, searchAccounts, callbacks = [callback], profile = 'jera', resolve = async id => ({did:id, handle:'sky.kairos.solar'})) {
  const store = new AuthStore(':memory:');
  let minted = 0, revoked = 0, authority = true;
  const sessions = new Set(['private-session']);
  const client = {
    identityResolver: { resolve },
    clientMetadata: { scope: 'atproto' }, jwks: { keys: [] },
    authorize: async (handle, options) => {
      // A fresh browser has no provider sessions. Bluesky refuses select_account
      // in that case; ordinary interactive authorization must remain possible.
      if (options.prompt === 'select_account' || options.prompt === 'none') throw new Error('account_selection_required');
      store.set('requested-scope', options.state, options.scope);
      store.set('authorization', options.state, { handle, ...options });
      return new URL(`https://identity.example/authorize?state=${options.state}`);
    },
    callback: async params => {
      if (params.get('proof') !== 'verified-by-test-sdk') throw Object.assign(new Error('invalid OAuth callback'), { status: 2 });
      store.set('verified-scope', did, store.get('requested-scope', params.get('state')));
      return { session: { did }, state: params.get('state') };
    },
    restore: async sub => { assert.equal(sub, did); if (!authority) throw new TokenRevokedError(did); return { did, getTokenInfo: async () => ({ sub: did, scope: store.get('verified-scope', did) }) }; },
  };
  const upstream = async (url, options) => {
    if (url.endsWith('/auth/session')) {
      assert.equal(options.headers.authorization, 'Bearer server-only');
      assert.equal(JSON.parse(options.body).principal, did);
      minted++;
      const bearer = 'minted-' + minted;
      sessions.add(bearer);
      return Response.json({ session: { principal: did, token: bearer, kind: 'account', expiresAt: Date.now() + JSON.parse(options.body).days * 86400000 } });
    }
    if (url.endsWith('/auth/logout')) {
      sessions.delete(options.headers.authorization.slice(7));
      return Response.json({ ok: true });
    }
    if (url.endsWith('/auth/revoke')) { revoked++; return Response.json({ revoked: 1 }); }
    if (url.endsWith('/q/currentIdentity')) {
      if (!sessions.has(options.headers.authorization.slice(7))) return Response.json({ denied: { code: 'E_AUTH' } }, { status: 401 });
      return Response.json({ data: { did } });
    }
    throw new Error('Unexpected backend operation');
  };
  const server = createServer(createHandler({ profile, client, store, publicOrigin: 'http://127.0.0.1', callbacks, snapbackOrigin: 'http://backend.test', serviceToken: 'server-only', searchAccounts, fetcher: upstream }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (path, value, headers = {}) => fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(value) });
  async function start(target = callback, purpose = '') {
    const verifier = token(), state = token();
    const response = await fetch(`${origin}/oauth/start?purpose=${purpose}&handle=${purpose ? did : 'alice.test'}&state=${state}&challenge=${digest(verifier)}&callback=${encodeURIComponent(target)}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    return { state, verifier, cookie: response.headers.get('set-cookie').split(';')[0] };
  }
  async function finish(flow, cookie = flow.cookie) {
    return fetch(`${origin}/oauth/callback?state=${flow.state}&proof=verified-by-test-sdk`, { headers: { cookie }, redirect: 'manual' });
  }
  return { store, origin, post, start, finish, minted: () => minted, revoked: () => revoked, revoke: () => { authority = false; } };
}

test('root-domain web handoff allows its exact origin and retains verifier/replay protection', async t => {
  const web = 'https://jera.ink/.exact/auth/callback';
  const f = await fixture(t, undefined, [callback, web]);
  const preflight = await fetch(f.origin + '/records/publish', { method: 'OPTIONS', headers: { origin: 'https://jera.ink', 'access-control-request-method': 'POST' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://jera.ink');
  assert.equal((await fetch(f.origin + '/records/publish', { method: 'OPTIONS', headers: { origin: 'https://jera.ink.attacker.test' } })).status, 403);
  const flow = await f.start(web);
  const back = new URL((await f.finish(flow)).headers.get('location'));
  assert.equal(back.origin + back.pathname, web);
  assert.equal(back.searchParams.has('token'), false);
  const payload = { state: flow.state, verifier: flow.verifier, code: back.searchParams.get('code') };
  assert.equal((await f.post('/oauth/exchange', { ...payload, verifier: token() }, { origin: 'https://jera.ink' })).status, 400);
  assert.equal((await f.post('/oauth/exchange', payload, { origin: 'https://jera.ink' })).status, 200);
  assert.equal((await f.post('/oauth/exchange', payload, { origin: 'https://jera.ink' })).status, 400);
  assert.equal(f.minted(), 1);
});

test('public account suggestions validate input and origin without minting a session', async t => {
  const queries = [];
  const f = await fixture(t, async query => {
    queries.push(query);
    return { query, items: [{ did, handle: 'alice.test', displayName: 'Alice' }], available: true, complete: true };
  });
  const response = await f.post('/oauth/accounts', { query: 'ali' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).items[0].handle, 'alice.test');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal((await f.post('/oauth/accounts', { query: 123 })).status, 400);
  assert.equal((await f.post('/oauth/accounts', { query: 'a'.repeat(254) })).status, 400);
  assert.equal((await f.post('/oauth/accounts', { query: 'ali' }, { origin: 'https://attacker.test' })).status, 403);
  assert.deepEqual(queries, ['ali']);
  assert.equal(f.minted(), 0);
});

test('only verified callback + original device verifier can mint the DID; handoff is single-use', async t => {
  const f = await fixture(t), flow = await f.start();
  assert.equal((await f.post('/oauth/exchange', { state: flow.state, verifier: flow.verifier, code: token(), did })).status, 400);
  const back = await f.finish(flow); assert.equal(back.status, 302);
  const code = new URL(back.headers.get('location')).searchParams.get('code');
  assert.equal((await f.post('/oauth/exchange', { state: flow.state, verifier: token(), code })).status, 400);
  const payload = { state: flow.state, verifier: flow.verifier, code };
  const replies = await Promise.all([f.post('/oauth/exchange', payload), f.post('/oauth/exchange', payload)]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 400]);
  assert.equal(f.minted(), 1);
  const session = (await replies.find(r => r.status === 200).json()).session;
  assert.equal(session.principal, did);
  assert.equal((await f.post('/oauth/check', {}, { authorization: `Bearer ${session.token}` })).status, 200);
  assert.equal((await f.post('/oauth/check', { did }, { authorization: 'Bearer forged' })).status, 401);
  f.revoke();
  assert.equal((await f.post('/oauth/check', {}, { authorization: `Bearer ${session.token}` })).status, 401);
  assert.equal(f.revoked(), 1);
});

test('callback rejects another browser, forged OAuth evidence and replay', async t => {
  const f = await fixture(t), flow = await f.start();
  assert.equal((await f.finish(flow, 'unrelated=cookie')).status, 400);
  assert.equal((await fetch(`${f.origin}/oauth/callback?state=${flow.state}`, { headers: { cookie: flow.cookie } })).status, 400);
  assert.equal((await f.finish(flow)).status, 302);
  assert.equal((await f.finish(flow)).status, 400);
  assert.equal(f.minted(), 0);
});

test('redirect allowlist, CORS and expiration cannot be bypassed', async t => {
  const f = await fixture(t);
  const response = await fetch(`${f.origin}/oauth/start?handle=alice.test&state=${token()}&challenge=${token()}&callback=https://attacker.test/`);
  assert.equal(response.status, 400);
  assert.equal((await f.post('/oauth/exchange', {}, { origin: 'https://attacker.test' })).status, 403);
  const flow = await f.start();
  f.store.set('flow', flow.state, f.store.get('flow', flow.state), -1);
  assert.equal((await f.finish(flow)).status, 400);
  assert.equal(f.minted(), 0);
});

test('SDK failures with a non-HTTP status cannot crash the server or expose details', async t => {
  const f = await fixture(t);
  // An unverified callback is handled as a generic failure, never an account.
  const r = await fetch(`${f.origin}/oauth/callback?state=${token()}&secret=not-for-errors`);
  assert.equal(r.status, 400);
  assert.ok(!(await r.text()).includes('not-for-errors'));
  assert.equal((await fetch(f.origin + '/oauth/health')).status, 200);
});

test('only an opted-in Jera exchange enrolls a device and the verified callback selects its policy', async t => {
  const web = 'https://jera.ink/.exact/auth/callback';
  for (const [profile, target, days] of [['jera', callback, 1], ['jera', web, 30], ['ansuz', callback, 1]]) {
    const f = await fixture(t, undefined, [callback, web], profile);
    const flow = await f.start(target);
    const back = new URL((await f.finish(flow)).headers.get('location'));
    const response = await f.post('/oauth/exchange', {state:flow.state, verifier:flow.verifier, code:back.searchParams.get('code'), rememberDevice:true});
    assert.equal(response.status, 200);
    const {session, deviceCredential, deviceExpiresAt} = await response.json();
    assert.equal(Math.round((session.expiresAt - Date.now()) / 86400000), days);
    if (profile === 'ansuz') {
      assert.equal(deviceCredential, undefined);
      continue;
    }
    assert.equal(Math.round((deviceExpiresAt - Date.now()) / 86400000), target === web ? 30 : 90);
    const headers = {authorization:'Bearer ' + deviceCredential};
    assert.equal((await f.post('/oauth/device/session', {}, headers)).status, 200);
    assert.equal((await f.post('/auth/refresh', {}, {authorization:'Bearer ' + session.token})).status, 403);
    assert.equal((await f.post('/oauth/device/logout', {}, headers)).status, 200);
    assert.equal((await f.post('/oauth/device/session', {}, headers)).status, 401);
  }
});

test('posting consent binds the verified OAuth DID to the existing Jera session without minting a second account session', async t => {
  const f = await fixture(t);
  const header = { authorization: 'Bearer private-session' };
  assert.equal((await (await f.post('/oauth/posting-status', { did }, header)).json()).enabled, false);
  assert.equal((await f.post('/records/bluesky', { did }, header)).status, 403);
  const flow = await f.start(callback, 'bluesky');
  assert.equal(f.store.get('requested-scope', flow.state), 'atproto repo:app.bsky.feed.post?action=create');
  const back = new URL((await f.finish(flow)).headers.get('location'));
  const result = await f.post('/oauth/exchange', { state: flow.state, verifier: flow.verifier, code: back.searchParams.get('code') }, header);
  assert.deepEqual(await result.json(), { did, enabled: true });
  assert.equal(f.minted(), 0);
  assert.equal((await (await f.post('/oauth/posting-status', { did }, header)).json()).enabled, true);
  assert.equal((await f.post('/records/bluesky', { did: 'did:plc:' + 'b'.repeat(24) }, header)).status, 403);
  f.store.set('verified-scope', did, 'atproto');
  assert.equal((await f.post('/records/bluesky', { did }, header)).status, 403);
});

test('Ansuz keeps identity-only sign-in and cannot initiate Bluesky posting', async t => {
  const f = await fixture(t, undefined, [callback], 'ansuz');
  const flow = await f.start();
  assert.equal(f.store.get('requested-scope', flow.state), 'atproto');
  const state = token();
  const start = new URL('/oauth/start', f.origin);
  start.search = new URLSearchParams({ purpose: 'bluesky', handle: did, state, challenge: digest(token()), callback });
  assert.equal((await fetch(start, { redirect: 'manual' })).status, 403);
  assert.equal(f.store.get('requested-scope', state), undefined);
  for (const path of ['/oauth/posting-status', '/records/bluesky']) {
    assert.equal((await f.post(path, { did }, { authorization: 'Bearer private-session' })).status, 404);
  }
});

test('remembered posting consent survives rotation on the authorized phone only', async t => {
  const f = await fixture(t);
  async function exchange(purpose, bearer) {
    const flow = await f.start(callback, purpose);
    const back = new URL((await f.finish(flow)).headers.get('location'));
    const response = await f.post('/oauth/exchange', { state: flow.state, verifier: flow.verifier, code: back.searchParams.get('code'), rememberDevice: true }, bearer ? { authorization: 'Bearer ' + bearer } : {});
    assert.equal(response.status, 200);
    return response.json();
  }
  const phone = await exchange('');
  const second = await exchange('');
  assert.deepEqual(await exchange('bluesky', phone.session.token), { did, enabled: true });
  const key = createHash('sha256').update(phone.deviceCredential).digest('hex');
  const device = f.store.get('device', key);
  device.access.expiresAt = Date.now();
  f.store.set('device', key, device);
  const resumed = await f.post('/oauth/device/session', {}, { authorization: 'Bearer ' + phone.deviceCredential });
  const { session } = await resumed.json();
  assert.notEqual(session.token, phone.session.token);
  const status = token => f.post('/oauth/posting-status', { did }, { authorization: 'Bearer ' + token });
  assert.equal((await (await status(session.token)).json()).enabled, true);
  assert.equal((await (await status(second.session.token)).json()).enabled, false);
  assert.equal((await status(phone.session.token)).status, 401);
});

test('Kairōs sends new accounts to its host and mints only after the ordinary verified exchange', async t => {
  const app = 'solar.kairos.exact:/oauth';
  const f = await fixture(t, undefined, [app], 'kairos');
  const verifier = token(), state = token();
  const query = new URLSearchParams({purpose:'create', state, challenge:digest(verifier), callback:app});
  const start = await fetch(f.origin + '/oauth/start?' + query, {redirect:'manual'});
  assert.equal(start.status, 302);
  assert.deepEqual(f.store.get('authorization', state), {
    handle:'https://kairos.solar', scope:'atproto', state, prompt:'create',
  });
  const cookie = start.headers.get('set-cookie').split(';')[0];
  const back = new URL((await f.finish({state, cookie})).headers.get('location'));
  assert.equal(back.protocol + back.pathname, app);
  assert.equal(f.minted(), 0);
  const payload = {state, verifier, code:back.searchParams.get('code')};
  assert.equal((await f.post('/oauth/exchange', {...payload, verifier:token()})).status, 400);
  const {session, handle} = await (await f.post('/oauth/exchange', payload)).json();
  assert.equal(handle, 'sky.kairos.solar');
  assert.equal(session.principal, did);
  assert.equal((await f.post('/oauth/exchange', payload)).status, 400);
  assert.equal(f.minted(), 1);
  const existing = await f.start(app);
  assert.equal(f.store.get('authorization', existing.state).prompt, 'consent');
});

test('registration cannot change another profile or take a handle, extra purpose or unapproved callback', async t => {
  for (const profile of ['jera','ansuz','kairos']) {
    const f = await fixture(t, undefined, [callback], profile);
    const cases = profile === 'kairos'
      ? ['&handle=other.test','&purpose=bluesky', '&handle=did:plc:abcdefghijklmnopqrstuvwx', '']
      : [''];
    for (const extra of cases) {
      const state = token();
      const query = new URLSearchParams({purpose:'create', state, challenge:token(),
        callback:profile === 'kairos' && !extra ? 'https://elsewhere.test/' : callback});
      const response = await fetch(f.origin + '/oauth/start?' + query + extra, {redirect:'manual'});
      assert.equal(response.status, 400);
      assert.equal(f.store.get('authorization', state), undefined);
    }
  }
});

test('a missing or mismatched handle does not change the verified Kairōs session', async t => {
  for (const resolve of [async () => { throw new Error('offline'); }, async () => ({did:'did:web:other.test',handle:'other.test'})]) {
    const f = await fixture(t, undefined, [callback], 'kairos', resolve);
    const flow = await f.start(callback);
    const back = new URL((await f.finish(flow)).headers.get('location'));
    const result = await f.post('/oauth/exchange', {state:flow.state, verifier:flow.verifier, code:back.searchParams.get('code')});
    const {session,handle} = await result.json();
    assert.equal(session.principal, did);
    assert.equal(handle, '');
  }
});

test('regular Kairōs can remember an iPhone after verified sign-in and end it on logout or revocation', async t => {
  const phone = 'solar.kairos.exact:/oauth';
  const web = 'https://kairos.solar/.exact/auth/callback';
  const f = await fixture(t, undefined, [phone, web], 'kairos');
  async function login(target, rememberDevice) {
    const flow = await f.start(target);
    const back = new URL((await f.finish(flow)).headers.get('location'));
    assert.equal(f.store.get('requested-scope', flow.state), 'atproto');
    const response = await f.post('/oauth/exchange', { state: flow.state, verifier: flow.verifier, code: back.searchParams.get('code'), rememberDevice });
    assert.equal(response.status, 200);
    return response.json();
  }
  assert.equal((await login(web, true)).deviceCredential, undefined);
  assert.equal((await login(phone, false)).deviceCredential, undefined);
  const {session, deviceCredential, deviceExpiresAt, handle} = await login(phone, true);
  const day = 86_400_000;
  assert.equal(handle, 'sky.kairos.solar');
  assert.equal(session.principal, did);
  assert.equal(Math.round((session.expiresAt - Date.now()) / day), 1);
  assert.equal(Math.round((deviceExpiresAt - Date.now()) / day), 90);
  const device = { authorization:'Bearer ' + deviceCredential };
  const bearer = { authorization:'Bearer ' + session.token };
  assert.equal((await f.post('/oauth/device/session', {}, bearer)).status, 401);
  assert.equal((await f.post('/auth/refresh', {}, bearer)).status, 403);
  assert.equal((await f.post('/oauth/device/session', {}, device)).status, 200);
  assert.equal((await f.post('/oauth/device/logout', {}, device)).status, 200);
  assert.equal((await f.post('/oauth/check', {}, bearer)).status, 401);
  assert.equal((await f.post('/oauth/device/session', {}, device)).status, 401);
  const next = await login(phone, true);
  f.revoke();
  assert.equal((await f.post('/oauth/device/session', {}, {authorization:'Bearer ' + next.deviceCredential})).status, 401);
  assert.equal(f.revoked(), 1);
});

test('a Kairōs phone can renew across 90 days of use, then expires after 90 days idle', async t => {
  const day = 86_400_000;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const phone = 'solar.kairos.exact:/oauth';
  const f = await fixture(t, undefined, [phone], 'kairos');
  const flow = await f.start(phone);
  const back = new URL((await f.finish(flow)).headers.get('location'));
  const exchange = await f.post('/oauth/exchange', {
    state:flow.state, verifier:flow.verifier, code:back.searchParams.get('code'), rememberDevice:true,
  });
  const {deviceCredential, session} = await exchange.json();
  const resume = () => f.post('/oauth/device/session', {}, {authorization:'Bearer ' + deviceCredential});
  let previous = session.token;
  for (const interval of [89, 89, 89]) {
    now += interval * day;
    const response = await resume();
    assert.equal(response.status, 200);
    const next = await response.json();
    assert.equal(next.session.principal, did);
    assert.notEqual(next.session.token, previous);
    assert.equal(next.session.expiresAt, now + day);
    assert.equal(next.deviceExpiresAt, now + 90 * day);
    previous = next.session.token;
  }
  now += 90 * day;
  const count = f.minted();
  assert.equal((await resume()).status, 401);
  assert.equal(f.minted(), count);
});
