'use strict';

const { isAllowedRequest, clientIp } = require('../lib/concierge/origin');
const { checkRateLimit } = require('../lib/concierge/rate-limit');
const { createLiveSession } = require('../lib/concierge/session');

function send(res, status, body, extraHeaders) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  res.end(JSON.stringify(body));
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Allow', 'POST, OPTIONS');
    res.end();
    return;
  }

  if (req.method !== 'POST') {
    send(res, 405, { error: 'method_not_allowed', message: 'Use POST to start a concierge session.' }, { Allow: 'POST, OPTIONS' });
    return;
  }

  if (!isAllowedRequest(req)) {
    send(res, 403, { error: 'forbidden', message: 'This concierge can only be started from the Villa Visoun website.' });
    return;
  }

  const ip = clientIp(req);
  const limit = checkRateLimit(ip);
  if (!limit.ok) {
    send(
      res,
      429,
      { error: 'rate_limited', message: 'Please wait a little while before starting another conversation.' },
      { 'Retry-After': String(limit.retryAfterSec) }
    );
    return;
  }

  try {
    const session = await createLiveSession();
    send(res, 200, {
      interactionId: session.interactionId,
      authToken: session.authToken,
      expiresAt: session.expiresAt,
    });
  } catch (error) {
    const status = error && error.status ? error.status : 500;
    const code = error && error.code ? error.code : 'server_error';
    const message =
      error && error.message && status < 500
        ? error.message
        : error && error.message
          ? error.message
          : 'The concierge could not start. Please try again shortly.';
    if (status >= 500) {
      console.error('live-session failed', code);
    }
    send(res, status, { error: code, message });
  }
};
