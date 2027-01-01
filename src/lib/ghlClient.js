'use strict';

const axios = require('axios');
const config = require('../config');
const {
  getConnection,
  updateTokens,
  decryptAccessToken,
  decryptRefreshToken
} = require('./tokenStore');

const tokenClient = axios.create({
  baseURL: config.ghl.oauthTokenUrl,
  timeout: 15000,
  headers: {
    'Content-Type': 'application/x-www-form-urlencoded'
  }
});

const apiClient = axios.create({
  baseURL: config.ghl.apiBaseUrl,
  timeout: 15000
});

// The store replaces the record on reconnect. Never share a pending request
// with a different connection, even if it belongs to the same user.
const pendingRefreshes = new WeakMap();

const refreshAccessToken = async (connection) => {
  const refreshToken = decryptRefreshToken(connection);
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: config.ghl.clientId,
    client_secret: config.ghl.clientSecret
  });

  const response = await tokenClient.post('', body);
  if (getConnection(connection.userId) !== connection || !connection.isActive) {
    throw Object.assign(new Error('GHL connection changed during refresh'), { statusCode: 401 });
  }
  const data = response.data;
  const lifetime = Number(data?.expires_in);
  const expiresAt = new Date(Date.now() + lifetime * 1000);
  if (typeof data?.access_token !== 'string' || !data.access_token.trim() ||
      !['string', 'number'].includes(typeof data.expires_in) ||
      !Number.isSafeInteger(lifetime) || lifetime <= 0 || !Number.isFinite(expiresAt.getTime()) ||
      (data.refresh_token != null && (typeof data.refresh_token !== 'string' || !data.refresh_token.trim()))) {
    throw Object.assign(new Error('Invalid GHL refresh response'), { statusCode: 502 });
  }

  updateTokens(connection.userId, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresAt
  });

  return data.access_token;
};

const ensureValidAccessToken = async (userId) => {
  const connection = getConnection(userId);
  if (!connection || !connection.isActive) {
    const err = new Error('No active GHL connection');
    err.statusCode = 401;
    throw err;
  }

  if (new Date() < connection.expiresAt) {
    return decryptAccessToken(connection);
  }

  let pending = pendingRefreshes.get(connection);
  if (!pending) {
    pending = refreshAccessToken(connection).finally(() => pendingRefreshes.delete(connection));
    pendingRefreshes.set(connection, pending);
  }
  return pending;
};

const request = async ({ userId, method, path, params, data }) => {
  const accessToken = await ensureValidAccessToken(userId);
  const response = await apiClient.request({
    method,
    url: path,
    params,
    data,
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });
  return response.data;
};

module.exports = {
  request,
  ensureValidAccessToken
};
