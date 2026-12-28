'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  formatIctTimestamp,
  signWebhookBody,
  verifyWebhookSignature,
  normalizeCallLog,
  clampUtf8,
  MAX_BODY_BYTES,
  FIELD_LIMITS,
} = require('../lib/concierge/call-log');
const {
  checkLogRateLimit,
  resetLogRateLimit,
  LOG_MAX_PER_WINDOW,
} = require('../lib/concierge/rate-limit');
const handler = require('../api/log-call');

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(key, value) {
      this.headers[key] = value;
    },
    end(chunk) {
      this.body = chunk || '';
    },
  };
}

async function invoke(req) {
  const res = mockRes();
  await handler(req, res);
  return {
    status: res.statusCode,
    headers: res.headers,
    json: res.body ? JSON.parse(res.body) : null,
  };
}

function allowedReq(overrides) {
  return {
    method: 'POST',
    headers: {
      origin: 'https://www.villavisoun.com',
      'x-villa-concierge': '1',
      'content-type': 'application/json',
      'x-forwarded-for': '9.9.9.9',
    },
    body: {
      session_id: 'interactions/abc',
      duration_sec: 42,
      end_reason: 'user_ended',
      language: 'English',
      guest_turns: 3,
      ai_turns: 4,
      first_guest_question: 'Do you have a jacuzzi?',
      transcript: 'Guest: Do you have a jacuzzi?\nConcierge: Yes.',
      page_url: 'https://www.villavisoun.com/',
      device: 'Desktop Chrome',
    },
    ...overrides,
  };
}

describe('ICT timestamp formatting', () => {
  it('formats Asia/Vientiane time as YYYY-MM-DD HH:MM:SS ICT', () => {
    assert.equal(
      formatIctTimestamp(new Date('2026-12-28T19:18:05.000Z')),
      '2026-12-29 02:18:05 ICT'
    );
  });
});

describe('Stripe-style HMAC signature', () => {
  it('signs t.rawBody with HMAC-SHA256 and verifies t=<unix>,v1=<hex>', () => {
    const secret = 'test-secret';
    const rawBody = '{"session_id":"interactions/abc"}';
    const signed = signWebhookBody(secret, rawBody, 1798485485);
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`1798485485.${rawBody}`)
      .digest('hex');
    assert.equal(signed.header, `t=1798485485,v1=${expected}`);
    assert.equal(verifyWebhookSignature(secret, rawBody, signed.header), true);
    assert.equal(verifyWebhookSignature(secret, rawBody + ' ', signed.header), false);
    assert.equal(verifyWebhookSignature('other-secret', rawBody, signed.header), false);
  });
});

describe('payload validation and clamping', () => {
  it('rejects a missing session_id or unknown end_reason', () => {
    assert.throws(() => normalizeCallLog({ end_reason: 'user_ended' }), (error) => {
      assert.equal(error.status, 400);
      return true;
    });
    assert.throws(
      () => normalizeCallLog({ session_id: 'interactions/abc', end_reason: 'nope' }),
      (error) => {
        assert.equal(error.status, 400);
        return true;
      }
    );
  });

  it('clamps oversized fields and numeric values', () => {
    const payload = normalizeCallLog(
      {
        session_id: 'x'.repeat(400),
        duration_sec: -12.8,
        end_reason: 'page_hidden',
        language: 'L'.repeat(80),
        guest_turns: 5000,
        ai_turns: -3,
        first_guest_question: 'Q'.repeat(400),
        transcript: 'T'.repeat(30000),
        page_url: 'https://www.villavisoun.com/' + 'p'.repeat(600),
        device: 'D'.repeat(120),
      },
      new Date('2026-12-28T19:18:05.000Z')
    );
    assert.equal(payload.session_id.length, 200);
    assert.equal(payload.duration_sec, 0);
    assert.equal(payload.language.length, 40);
    assert.equal(payload.guest_turns, 1000);
    assert.equal(payload.ai_turns, 0);
    assert.equal(payload.first_guest_question.length, 280);
    assert.equal(payload.transcript.length, 24000);
    assert.equal(payload.page_url.length, 500);
    assert.equal(payload.device.length, 80);
    assert.equal(payload.timestamp_ict, '2026-12-29 02:18:05 ICT');
  });

  it('clamps multibyte transcripts by UTF-8 byte size', () => {
    const thai = 'ก'.repeat(20000);
    assert.ok(Buffer.byteLength(thai, 'utf8') > FIELD_LIMITS.transcriptBytes);
    const clamped = clampUtf8(thai, FIELD_LIMITS.transcript, FIELD_LIMITS.transcriptBytes);
    assert.ok(Buffer.byteLength(clamped, 'utf8') <= FIELD_LIMITS.transcriptBytes);
    assert.ok(clamped.length < thai.length);

    const payload = normalizeCallLog({
      session_id: 'interactions/abc',
      duration_sec: 12,
      end_reason: 'user_ended',
      transcript: thai,
    });
    assert.ok(Buffer.byteLength(payload.transcript, 'utf8') <= FIELD_LIMITS.transcriptBytes);
  });
});

describe('log-call rate limiting', () => {
  beforeEach(() => resetLogRateLimit());

  it('allows a burst and then blocks the same IP', () => {
    for (let i = 0; i < LOG_MAX_PER_WINDOW; i += 1) {
      assert.equal(checkLogRateLimit('1.1.1.1', 1000).ok, true);
    }
    const blocked = checkLogRateLimit('1.1.1.1', 1000);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.retryAfterSec > 0);
    assert.equal(checkLogRateLimit('2.2.2.2', 1000).ok, true);
  });
});

describe('HTTP handler', () => {
  const originalUrl = process.env.CALL_LOG_WEBHOOK_URL;
  const originalSecret = process.env.CALL_LOG_WEBHOOK_SECRET;
  const originalFetch = global.fetch;
  let fetchCalls;

  beforeEach(() => {
    resetLogRateLimit();
    fetchCalls = [];
    process.env.CALL_LOG_WEBHOOK_URL = 'https://example.test/call-log';
    process.env.CALL_LOG_WEBHOOK_SECRET = 'test-secret';
    global.fetch = async (url, init) => {
      fetchCalls.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () => '{}',
      };
    };
  });

  afterEach(() => {
    if (originalUrl === undefined) delete process.env.CALL_LOG_WEBHOOK_URL;
    else process.env.CALL_LOG_WEBHOOK_URL = originalUrl;
    if (originalSecret === undefined) delete process.env.CALL_LOG_WEBHOOK_SECRET;
    else process.env.CALL_LOG_WEBHOOK_SECRET = originalSecret;
    global.fetch = originalFetch;
  });

  it('rejects GET', async () => {
    const result = await invoke({
      method: 'GET',
      headers: { origin: 'https://www.villavisoun.com', 'x-villa-concierge': '1' },
    });
    assert.equal(result.status, 405);
    assert.equal(result.headers['Cache-Control'], 'no-store');
  });

  it('rejects unknown origins and missing concierge header', async () => {
    const unknown = await invoke(allowedReq({
      headers: { origin: 'https://evil.example', 'x-villa-concierge': '1' },
    }));
    assert.equal(unknown.status, 403);

    const missingHeader = await invoke(allowedReq({
      headers: { origin: 'https://www.villavisoun.com' },
    }));
    assert.equal(missingHeader.status, 403);
    assert.equal(fetchCalls.length, 0);
  });

  it('returns 503 when webhook env vars are missing', async () => {
    delete process.env.CALL_LOG_WEBHOOK_URL;
    delete process.env.CALL_LOG_WEBHOOK_SECRET;
    const result = await invoke(allowedReq());
    assert.equal(result.status, 503);
    assert.equal(result.json.error, 'missing_webhook_config');
    assert.equal(fetchCalls.length, 0);
  });

  it('returns 413 when the body exceeds 64 KB', async () => {
    const result = await invoke(allowedReq({
      body: 'x'.repeat(MAX_BODY_BYTES + 1),
    }));
    assert.equal(result.status, 413);
    assert.equal(result.json.error, 'payload_too_large');
  });

  it('returns 400 for invalid JSON payloads', async () => {
    const result = await invoke(allowedReq({ body: '{not-json' }));
    assert.equal(result.status, 400);
    assert.equal(result.json.error, 'invalid_payload');
  });

  it('forwards a signed ICT payload to the webhook', async () => {
    const before = Math.floor(Date.now() / 1000);
    const result = await invoke(allowedReq());
    const after = Math.floor(Date.now() / 1000);
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, true);
    assert.equal(result.headers['Cache-Control'], 'no-store');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://example.test/call-log');
    assert.equal(fetchCalls[0].init.method, 'POST');
    assert.equal(fetchCalls[0].init.headers['Content-Type'], 'application/json');

    const rawBody = fetchCalls[0].init.body;
    const payload = JSON.parse(rawBody);
    assert.equal(payload.session_id, 'interactions/abc');
    assert.equal(payload.duration_sec, 42);
    assert.equal(payload.end_reason, 'user_ended');
    assert.equal(payload.language, 'English');
    assert.equal(payload.guest_turns, 3);
    assert.equal(payload.ai_turns, 4);
    assert.equal(payload.first_guest_question, 'Do you have a jacuzzi?');
    assert.equal(payload.transcript, 'Guest: Do you have a jacuzzi?\nConcierge: Yes.');
    assert.equal(payload.page_url, 'https://www.villavisoun.com/');
    assert.equal(payload.device, 'Desktop Chrome');
    assert.match(payload.timestamp_ict, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} ICT$/);

    const header = fetchCalls[0].init.headers['x-villavisoun-signature'];
    const match = /^t=(\d+),v1=([0-9a-f]+)$/.exec(header);
    assert.ok(match);
    const timestamp = Number(match[1]);
    assert.ok(timestamp >= before && timestamp <= after);
    const expected = crypto
      .createHmac('sha256', 'test-secret')
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');
    assert.equal(match[2], expected);
    assert.equal(verifyWebhookSignature('test-secret', rawBody, header), true);
  });

  it('clamps forwarded payload fields', async () => {
    const result = await invoke(allowedReq({
      body: {
        session_id: 'interactions/abc',
        duration_sec: 999999,
        end_reason: 'drawer_closed',
        language: 'English',
        guest_turns: 1,
        ai_turns: 1,
        first_guest_question: 'Q'.repeat(400),
        transcript: 'T'.repeat(30000),
        page_url: 'https://www.villavisoun.com/',
        device: 'Mobile Safari',
      },
    }));
    assert.equal(result.status, 200);
    const payload = JSON.parse(fetchCalls[0].init.body);
    assert.equal(payload.duration_sec, 86400);
    assert.equal(payload.first_guest_question.length, 280);
    assert.equal(payload.transcript.length, 24000);
  });

  it('returns 429 after too many log requests from one IP', async () => {
    const req = allowedReq({
      headers: {
        origin: 'https://villavisoun.com',
        'x-villa-concierge': '1',
        'x-forwarded-for': '8.8.8.8',
      },
    });
    for (let i = 0; i < LOG_MAX_PER_WINDOW; i += 1) {
      const result = await invoke(req);
      assert.equal(result.status, 200);
    }
    const blocked = await invoke(req);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error, 'rate_limited');
  });
});
