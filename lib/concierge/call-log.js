'use strict';

const crypto = require('node:crypto');

const MAX_BODY_BYTES = 64 * 1024;
const WEBHOOK_TIMEOUT_MS = 9000;
const END_REASONS = new Set([
  'user_ended',
  'drawer_closed',
  'session_completed',
  'session_cancelled',
  'connection_error',
  'page_hidden',
]);

const FIELD_LIMITS = {
  session_id: 200,
  language: 40,
  first_guest_question: 280,
  transcript: 24000,
  transcriptBytes: 48 * 1024,
  page_url: 500,
  device: 80,
};

function jsonError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function clampString(value, max) {
  const text = value == null ? '' : String(value);
  if (text.length <= max) return text;
  return text.slice(0, max);
}

function clampUtf8(value, maxChars, maxBytes) {
  const text = clampString(value, maxChars);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  if (low > 0) {
    const code = text.charCodeAt(low - 1);
    if (code >= 0xd800 && code <= 0xdbff) low -= 1;
  }
  return text.slice(0, low);
}

function clampInt(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function formatIctTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Vientiane',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const lookup = {};
  for (const part of parts) {
    if (part.type !== 'literal') lookup[part.type] = part.value;
  }
  return `${lookup.year}-${lookup.month}-${lookup.day} ${lookup.hour}:${lookup.minute}:${lookup.second} ICT`;
}

function signWebhookBody(secret, rawBody, unixSeconds = Math.floor(Date.now() / 1000)) {
  const t = unixSeconds;
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return { t, header: `t=${t},v1=${sig}` };
}

function verifyWebhookSignature(secret, rawBody, header) {
  if (!header || typeof header !== 'string') return false;
  const match = /^t=(\d+),v1=([0-9a-f]+)$/.exec(header.trim());
  if (!match) return false;
  const expected = signWebhookBody(secret, rawBody, Number(match[1]));
  const actual = Buffer.from(match[2], 'hex');
  const wanted = Buffer.from(expected.header.split('v1=')[1], 'hex');
  if (actual.length !== wanted.length) return false;
  return crypto.timingSafeEqual(actual, wanted);
}

function readContentLength(req) {
  const headers = (req && req.headers) || {};
  const raw = headers['content-length'] || headers['Content-Length'];
  if (raw == null || raw === '') return null;
  const length = Number(raw);
  return Number.isFinite(length) ? length : null;
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  const declared = readContentLength(req);
  if (declared != null && declared > maxBytes) {
    return Promise.reject(jsonError(413, 'payload_too_large', 'Call log payload is too large.'));
  }

  if (req && typeof req.body === 'string') {
    if (Buffer.byteLength(req.body) > maxBytes) {
      return Promise.reject(jsonError(413, 'payload_too_large', 'Call log payload is too large.'));
    }
    return Promise.resolve(req.body);
  }

  if (req && Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) {
      return Promise.reject(jsonError(413, 'payload_too_large', 'Call log payload is too large.'));
    }
    return Promise.resolve(req.body.toString('utf8'));
  }

  if (req && req.body && typeof req.body === 'object') {
    const raw = JSON.stringify(req.body);
    if (Buffer.byteLength(raw) > maxBytes) {
      return Promise.reject(jsonError(413, 'payload_too_large', 'Call log payload is too large.'));
    }
    return Promise.resolve(raw);
  }

  if (!req || typeof req.on !== 'function') {
    return Promise.resolve('');
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    function fail(error) {
      if (settled) return;
      settled = true;
      reject(error);
    }

    req.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        fail(jsonError(413, 'payload_too_large', 'Call log payload is too large.'));
        if (typeof req.destroy === 'function') req.destroy();
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      fail(error);
    });
  });
}

function parseJsonBody(raw) {
  if (!raw || !String(raw).trim()) {
    throw jsonError(400, 'invalid_payload', 'Call log body must be JSON.');
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw jsonError(400, 'invalid_payload', 'Call log body must be a JSON object.');
    }
    return parsed;
  } catch (error) {
    if (error && error.status) throw error;
    throw jsonError(400, 'invalid_payload', 'Call log body must be JSON.');
  }
}

function normalizeCallLog(input, now = new Date()) {
  const sessionId = clampString(input.session_id, FIELD_LIMITS.session_id).trim();
  if (!sessionId) {
    throw jsonError(400, 'invalid_payload', 'session_id is required.');
  }

  const endReason = clampString(input.end_reason, 40).trim();
  if (!END_REASONS.has(endReason)) {
    throw jsonError(400, 'invalid_payload', 'end_reason is invalid.');
  }

  return {
    timestamp_ict: formatIctTimestamp(now),
    session_id: sessionId,
    duration_sec: clampInt(input.duration_sec, 0, 24 * 60 * 60),
    end_reason: endReason,
    language: clampString(input.language, FIELD_LIMITS.language).trim() || 'English',
    guest_turns: clampInt(input.guest_turns, 0, 1000),
    ai_turns: clampInt(input.ai_turns, 0, 1000),
    first_guest_question: clampString(input.first_guest_question, FIELD_LIMITS.first_guest_question),
    transcript: clampUtf8(input.transcript, FIELD_LIMITS.transcript, FIELD_LIMITS.transcriptBytes),
    page_url: clampString(input.page_url, FIELD_LIMITS.page_url),
    device: clampString(input.device, FIELD_LIMITS.device),
  };
}

async function forwardCallLog({
  payload,
  webhookUrl,
  webhookSecret,
  fetchImpl = fetch,
  timeoutMs = WEBHOOK_TIMEOUT_MS,
  nowMs = Date.now(),
}) {
  if (!webhookUrl || !webhookSecret) {
    throw jsonError(503, 'missing_webhook_config', 'Call logging is not configured.');
  }

  const rawBody = JSON.stringify(payload);
  const signed = signWebhookBody(webhookSecret, rawBody, Math.floor(nowMs / 1000));
  const controller = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;

  let response;
  try {
    response = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-villavisoun-signature': signed.header,
      },
      body: rawBody,
      signal: controller,
    });
  } catch (error) {
    const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw jsonError(
      timedOut ? 504 : 502,
      timedOut ? 'webhook_timeout' : 'webhook_failed',
      'Call logging is temporarily unavailable.'
    );
  }

  if (!response || !response.ok) {
    throw jsonError(502, 'webhook_failed', 'Call logging is temporarily unavailable.');
  }

  return { rawBody, signature: signed.header };
}

module.exports = {
  MAX_BODY_BYTES,
  WEBHOOK_TIMEOUT_MS,
  END_REASONS,
  FIELD_LIMITS,
  clampUtf8,
  formatIctTimestamp,
  signWebhookBody,
  verifyWebhookSignature,
  readRawBody,
  parseJsonBody,
  normalizeCallLog,
  forwardCallLog,
};
