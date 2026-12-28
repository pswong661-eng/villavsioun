'use strict';

const { isAllowedRequest, clientIp } = require('../lib/concierge/origin');
const { checkLogRateLimit } = require('../lib/concierge/rate-limit');
const {
  readRawBody,
  parseJsonBody,
  normalizeCallLog,
  forwardCallLog,
} = require('../lib/concierge/call-log');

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
    send(res, 405, { error: 'method_not_allowed', message: 'Use POST to log a concierge call.' }, { Allow: 'POST, OPTIONS' });
    return;
  }

  if (!isAllowedRequest(req)) {
    send(res, 403, { error: 'forbidden', message: 'This concierge can only be started from the Villa Visoun website.' });
    return;
  }

  const ip = clientIp(req);
  const limit = checkLogRateLimit(ip);
  if (!limit.ok) {
    send(
      res,
      429,
      { error: 'rate_limited', message: 'Please wait a little while before sending another call log.' },
      { 'Retry-After': String(limit.retryAfterSec) }
    );
    return;
  }

  try {
    const raw = await readRawBody(req);
    const input = parseJsonBody(raw);
    const payload = normalizeCallLog(input);
    await forwardCallLog({
      payload,
      webhookUrl: process.env.CALL_LOG_WEBHOOK_URL,
      webhookSecret: process.env.CALL_LOG_WEBHOOK_SECRET,
    });
    send(res, 200, { ok: true });
  } catch (error) {
    const status = error && error.status ? error.status : 500;
    const code = error && error.code ? error.code : 'server_error';
    const message =
      error && error.message && status < 500
        ? error.message
        : error && error.message
          ? error.message
          : 'The call log could not be saved. Please try again shortly.';
    if (status >= 500) {
      console.error('log-call failed', code);
    }
    send(res, status, { error: code, message });
  }
};
