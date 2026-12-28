'use strict';

const { buildSystemInstruction } = require('./prompt');
const { loadBookedNights } = require('./ical');

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const TOKEN_TTL_MS = 20 * 60 * 1000;
const GEMINI_TIMEOUT_MS = 12000;

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (controller) controller.abort();
      reject(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      fetchImpl(url, controller ? { ...init, signal: controller.signal } : init),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function jsonError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function createLiveSession(options = {}) {
  const apiKey = options.apiKey || process.env.GEMINI_API_KEY;
  const icalUrl = options.icalUrl === undefined ? process.env.AIRBNB_ICAL_URL : options.icalUrl;
  const fetchImpl = options.fetchImpl || fetch;
  const now = options.now || Date.now();

  if (!apiKey) {
    throw jsonError(503, 'missing_api_key', 'The concierge is not configured yet.');
  }

  const availability = await loadBookedNights(icalUrl, fetchImpl, now);
  const expireTime = new Date(now + TOKEN_TTL_MS).toISOString();
  const systemInstruction = buildSystemInstruction(availability);

  let createResponse;
  try {
    createResponse = await fetchWithTimeout(fetchImpl, `${GEMINI_BASE}/interactions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      model: 'gemini-live-1',
      store: false,
      system_instruction: systemInstruction,
      generation_config: {
        thinking_level: 'minimal',
        speech_config: [{ voice: 'Erinome' }],
      },
    }),
    }, GEMINI_TIMEOUT_MS);
  } catch (error) {
    console.error('Gemini interaction create failed', error && error.message ? error.message : error);
    throw jsonError(502, 'session_failed', 'The concierge could not start. Please try again shortly.');
  }

  const created = await readJson(createResponse);
  if (!createResponse.ok || !created.id) {
    console.error('Gemini interaction create failed', createResponse.status);
    const status = createResponse.status === 429 ? 429 : 502;
    const code = createResponse.status === 429 ? 'rate_limited' : 'session_failed';
    throw jsonError(
      status,
      code,
      status === 429
        ? 'The concierge is busy just now. Please try again in a little while.'
        : 'The concierge could not start. Please try again shortly.'
    );
  }

  let tokenResponse;
  try {
    tokenResponse = await fetchWithTimeout(
    fetchImpl,
    `${GEMINI_BASE}/interactions/${encodeURIComponent(created.id)}/auth_tokens`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({ expire_time: expireTime }),
    },
    GEMINI_TIMEOUT_MS
    );
  } catch (error) {
    console.error('Gemini auth token mint failed', error && error.message ? error.message : error);
    throw jsonError(502, 'token_failed', 'The concierge could not start. Please try again shortly.');
  }

  const tokenPayload = await readJson(tokenResponse);
  if (!tokenResponse.ok || !tokenPayload.auth_token) {
    console.error('Gemini auth token mint failed', tokenResponse.status);
    const status = tokenResponse.status === 429 ? 429 : 502;
    throw jsonError(
      status,
      status === 429 ? 'rate_limited' : 'token_failed',
      status === 429
        ? 'The concierge is busy just now. Please try again in a little while.'
        : 'The concierge could not start. Please try again shortly.'
    );
  }

  return {
    interactionId: created.id,
    authToken: tokenPayload.auth_token,
    expiresAt: tokenPayload.expires_at || expireTime,
  };
}

module.exports = {
  TOKEN_TTL_MS,
  createLiveSession,
};
