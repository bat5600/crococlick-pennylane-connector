'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const axios = require('axios');

// Use an in-process adapter. No OAuth client or network access is needed.
Object.assign(process.env, {
  BASE_URL: 'http://localhost',
  GHL_CLIENT_ID: 'fixture',
  GHL_CLIENT_SECRET: 'fixture',
  GHL_OAUTH_TOKEN_URL: 'https://example.invalid/token',
  ENCRYPTION_KEY_HEX: randomBytes(32).toString('hex')
});
let respond;
axios.defaults.adapter = async request => ({ status: 200, data: await respond(request) });
const { ensureValidAccessToken } = require('../src/lib/ghlClient');
const { saveConnection, deleteConnection, getConnection, decryptRefreshToken } = require('../src/lib/tokenStore');

function connect(userId, accessToken = 'old', expiresAt = new Date(0)) {
  saveConnection(userId, { accessToken, refreshToken: 'refresh-' + userId, expiresAt });
}

test('simultaneous callers share one refresh per connection and cache the result', async () => {
  connect('a');
  connect('b');
  let calls = 0;
  respond = request => {
    calls++;
    const token = new URLSearchParams(request.data).get('refresh_token');
    return { access_token: 'new-' + token, expires_in: '3600' };
  };
  const values = await Promise.all(['a', 'b', 'a', 'a'].map(ensureValidAccessToken));
  assert.deepEqual(values, ['new-refresh-a', 'new-refresh-b', 'new-refresh-a', 'new-refresh-a']);
  assert.equal(await ensureValidAccessToken('a'), 'new-refresh-a');
  assert.equal(decryptRefreshToken(getConnection('a')), 'refresh-a');
  assert.equal(calls, 2);
});

test('a failed refresh can be retried and a rotated token is saved', async () => {
  connect('retry');
  respond = () => { throw new Error('offline'); };
  await assert.rejects(ensureValidAccessToken('retry'), /offline/);
  respond = () => ({ access_token: 'next', refresh_token: 'rotated', expires_in: 60 });
  assert.equal(await ensureValidAccessToken('retry'), 'next');
  assert.equal(decryptRefreshToken(getConnection('retry')), 'rotated');
});

test('a late response cannot overwrite a replacement or revive a deleted connection', async () => {
  for (const replace of [true, false]) {
    connect('change');
    let finish;
    respond = () => new Promise(resolve => { finish = resolve; });
    const pending = ensureValidAccessToken('change');
    await new Promise(resolve => setImmediate(resolve));
    deleteConnection('change');
    if (replace) connect('change', 'replacement', new Date(Date.now() + 60_000));
    finish({ access_token: 'stale', expires_in: 60 });
    await assert.rejects(pending, { statusCode: 401 });
    if (replace) assert.equal(await ensureValidAccessToken('change'), 'replacement');
    else assert.equal(getConnection('change'), null);
  }
});

test('an incomplete response leaves the stored refresh token untouched', async () => {
  connect('incomplete');
  for (const data of [{}, {access_token:'short', expires_in:0}, {access_token:'short', expires_in:'NaN'}]) {
    respond = () => ({ ...data, refresh_token: 'bad' });
    await assert.rejects(ensureValidAccessToken('incomplete'), { statusCode: 502 });
    assert.equal(decryptRefreshToken(getConnection('incomplete')), 'refresh-incomplete');
  }
});
