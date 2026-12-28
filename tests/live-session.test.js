'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { parseBookedNights, loadBookedNights, resetIcalCache } = require('../lib/concierge/ical');
const { isAllowedHost, isAllowedRequest, hostnameFromUrl } = require('../lib/concierge/origin');
const { checkRateLimit, resetRateLimit, MAX_PER_WINDOW } = require('../lib/concierge/rate-limit');
const { buildSystemInstruction } = require('../lib/concierge/prompt');
const { createLiveSession } = require('../lib/concierge/session');
const handler = require('../api/live-session');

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

const SAMPLE_ICAL = `BEGIN:VCALENDAR
BEGIN:VEVENT
DTSTART;VALUE=DATE:20261230
DTEND;VALUE=DATE:20270102
SUMMARY:Reserved
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20270110
DTEND;VALUE=DATE:20270111
STATUS:CANCELLED
END:VEVENT
BEGIN:VEVENT
DTSTART:20270115T070000Z
DTEND:20270117T040000Z
SUMMARY:Reserved
END:VEVENT
END:VCALENDAR
`;

describe('iCal parsing', () => {
  it('expands booked nights in Asia/Vientiane and skips cancelled events', () => {
    const nights = parseBookedNights(SAMPLE_ICAL);
    assert.deepEqual(nights, [
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-15',
      '2027-01-16',
    ]);
  });

  it('falls back when the calendar URL is unset', async () => {
    resetIcalCache();
    const result = await loadBookedNights('', async () => {
      throw new Error('should not fetch');
    });
    assert.equal(result.ok, false);
    assert.equal(result.message, 'availability must be confirmed with Eric');
  });

  it('falls back when the calendar fetch fails', async () => {
    resetIcalCache();
    const result = await loadBookedNights('https://example.test/calendar.ics', async () => {
      throw new Error('network down');
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /confirmed with Eric/);
  });

  it('falls back when the calendar body is not an iCalendar feed', async () => {
    resetIcalCache();
    const result = await loadBookedNights('https://example.test/calendar.ics', async () => ({
      ok: true,
      status: 200,
      text: async () => '<html>not a calendar</html>',
    }));
    assert.equal(result.ok, false);
    assert.match(result.message, /confirmed with Eric/);
  });

  it('falls back when the calendar fetch times out', async () => {
    resetIcalCache();
    const result = await loadBookedNights(
      'https://example.test/calendar.ics',
      () => new Promise(() => {}),
      Date.now(),
      30
    );
    assert.equal(result.ok, false);
    assert.match(result.message, /confirmed with Eric/);
  });

  it('caches a successful calendar fetch', async () => {
    resetIcalCache();
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        text: async () => SAMPLE_ICAL,
      };
    };
    const first = await loadBookedNights('https://example.test/calendar.ics', fetchImpl, 1000);
    const second = await loadBookedNights('https://example.test/calendar.ics', fetchImpl, 2000);
    assert.equal(first.ok, true);
    assert.equal(second.source, 'cache');
    assert.equal(calls, 1);
  });
});

describe('origin checks', () => {
  it('allows the villa domains and Vercel preview hosts', () => {
    assert.equal(isAllowedHost('villavisoun.com'), true);
    assert.equal(isAllowedHost('www.villavisoun.com'), true);
    assert.equal(isAllowedHost('villavsioun-git-cursor-call-19d596-eric-wongs-projects-cf3fc748.vercel.app'), true);
    assert.equal(isAllowedHost('villavsioun.vercel.app'), true);
    assert.equal(isAllowedHost('villavsioun-git-feature.vercel.app'), false);
    assert.equal(isAllowedHost('evil.vercel.app'), false);
    assert.equal(isAllowedHost('evil.example'), false);
    assert.equal(hostnameFromUrl('https://www.villavisoun.com/'), 'www.villavisoun.com');
  });

  it('reads Origin or Referer from the request', () => {
    assert.equal(isAllowedRequest({
      headers: { origin: 'https://villavisoun.com', 'x-villa-concierge': '1' },
    }), true);
    assert.equal(isAllowedRequest({
      headers: {
        referer: 'https://villavsioun-git-cursor-call-19d596-eric-wongs-projects-cf3fc748.vercel.app/',
        host: 'villavsioun-git-cursor-call-19d596-eric-wongs-projects-cf3fc748.vercel.app',
        'x-villa-concierge': '1',
      },
    }), true);
    assert.equal(isAllowedRequest({
      headers: { origin: 'https://villavsioun-lookalike.vercel.app', 'x-villa-concierge': '1' },
    }), false);
    assert.equal(isAllowedRequest({ headers: { origin: 'https://villavisoun.com' } }), false);
    assert.equal(isAllowedRequest({ headers: {} }), false);
  });
});

describe('rate limiting', () => {
  beforeEach(() => resetRateLimit());

  it('allows a small burst and then blocks the same IP', () => {
    for (let i = 0; i < MAX_PER_WINDOW; i += 1) {
      assert.equal(checkRateLimit('1.1.1.1', 1000).ok, true);
    }
    const blocked = checkRateLimit('1.1.1.1', 1000);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.retryAfterSec > 0);
    assert.equal(checkRateLimit('2.2.2.2', 1000).ok, true);
  });
});

describe('prompt', () => {
  it('tells the model to confirm availability with Eric when the calendar is missing', () => {
    const prompt = buildSystemInstruction({ ok: false, nights: [] });
    assert.match(prompt, /availability must be confirmed with Eric/);
    assert.match(prompt, /Email, Airbnb, or Trip.com buttons/);
    assert.doesNotMatch(prompt, /end_call/);
    assert.doesNotMatch(prompt, /may be recorded/);
    assert.match(prompt, /240 US dollars/);
    assert.match(prompt, /216 US dollars/);
  });
});

describe('createLiveSession', () => {
  const originalKey = process.env.GEMINI_API_KEY;
  const originalIcal = process.env.AIRBNB_ICAL_URL;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
    if (originalIcal === undefined) delete process.env.AIRBNB_ICAL_URL;
    else process.env.AIRBNB_ICAL_URL = originalIcal;
    resetIcalCache();
  });

  it('fails cleanly when GEMINI_API_KEY is missing', async () => {
    delete process.env.GEMINI_API_KEY;
    await assert.rejects(() => createLiveSession({ apiKey: '' }), (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, 'missing_api_key');
      return true;
    });
  });

  it('creates an interaction and returns only the public session fields', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      if (String(url).endsWith('/interactions')) {
        const body = JSON.parse(init.body);
        assert.equal(body.model, 'gemini-live-1');
        assert.equal(body.store, false);
        assert.equal(body.generation_config.thinking_level, 'minimal');
        assert.equal(body.generation_config.speech_config[0].voice, 'Erinome');
        assert.match(body.system_instruction, /availability must be confirmed with Eric/);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: 'interactions/abc' }),
        };
      }
      if (String(url).includes('/auth_tokens')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            auth_token: 'auth_tokens/deadbeef',
            expires_at: '2026-12-28T19:00:00.000Z',
          }),
        };
      }
      throw new Error(`unexpected url ${url}`);
    };

    const session = await createLiveSession({
      apiKey: 'test-key',
      icalUrl: '',
      fetchImpl,
      now: Date.parse('2026-12-28T18:40:00.000Z'),
    });

    assert.deepEqual(session, {
      interactionId: 'interactions/abc',
      authToken: 'auth_tokens/deadbeef',
      expiresAt: '2026-12-28T19:00:00.000Z',
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].init.headers['x-goog-api-key'], 'test-key');
  });
});

describe('HTTP handler', () => {
  const originalKey = process.env.GEMINI_API_KEY;

  beforeEach(() => {
    resetRateLimit();
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  });

  it('rejects GET', async () => {
    const result = await invoke({
      method: 'GET',
      headers: { origin: 'https://www.villavisoun.com', 'x-villa-concierge': '1' },
    });
    assert.equal(result.status, 405);
  });

  it('rejects unknown origins', async () => {
    const result = await invoke({
      method: 'POST',
      headers: { origin: 'https://evil.example', 'x-villa-concierge': '1' },
    });
    assert.equal(result.status, 403);
  });

  it('returns 503 when the API key is missing', async () => {
    const result = await invoke({
      method: 'POST',
      headers: {
        origin: 'https://www.villavisoun.com',
        'x-villa-concierge': '1',
        'x-forwarded-for': '9.9.9.9',
      },
    });
    assert.equal(result.status, 503);
    assert.equal(result.json.error, 'missing_api_key');
  });

  it('returns 429 after too many requests from one IP', async () => {
    const req = {
      method: 'POST',
      headers: {
        origin: 'https://villavisoun.com',
        'x-villa-concierge': '1',
        'x-forwarded-for': '8.8.8.8',
      },
    };
    for (let i = 0; i < MAX_PER_WINDOW; i += 1) {
      const result = await invoke(req);
      assert.equal(result.status, 503);
    }
    const blocked = await invoke(req);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error, 'rate_limited');
  });
});
