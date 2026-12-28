'use strict';

const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 6;
const MAX_GLOBAL_PER_WINDOW = 40;
const LOG_MAX_PER_WINDOW = 12;
const LOG_MAX_GLOBAL_PER_WINDOW = 80;

function createRateLimiter(maxPerWindow, maxGlobalPerWindow, windowMs) {
  const buckets = new Map();
  let globalBucket = { start: 0, count: 0 };

  function prune(now) {
    for (const [key, entry] of buckets) {
      if (now - entry.start >= windowMs) buckets.delete(key);
    }
  }

  function check(ip, now = Date.now()) {
    prune(now);
    if (!globalBucket.start || now - globalBucket.start >= windowMs) {
      globalBucket = { start: now, count: 0 };
    }
    if (globalBucket.count >= maxGlobalPerWindow) {
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - globalBucket.start)) / 1000));
      return { ok: false, remaining: 0, retryAfterSec };
    }
    const key = ip || 'unknown';
    const current = buckets.get(key);
    if (!current || now - current.start >= windowMs) {
      buckets.set(key, { start: now, count: 1 });
      globalBucket.count += 1;
      return { ok: true, remaining: maxPerWindow - 1, retryAfterSec: 0 };
    }
    if (current.count >= maxPerWindow) {
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - current.start)) / 1000));
      return { ok: false, remaining: 0, retryAfterSec };
    }
    current.count += 1;
    globalBucket.count += 1;
    return { ok: true, remaining: maxPerWindow - current.count, retryAfterSec: 0 };
  }

  function reset() {
    buckets.clear();
    globalBucket = { start: 0, count: 0 };
  }

  return { check, reset };
}

const sessionLimiter = createRateLimiter(MAX_PER_WINDOW, MAX_GLOBAL_PER_WINDOW, WINDOW_MS);
const logLimiter = createRateLimiter(LOG_MAX_PER_WINDOW, LOG_MAX_GLOBAL_PER_WINDOW, WINDOW_MS);

function checkRateLimit(ip, now = Date.now()) {
  return sessionLimiter.check(ip, now);
}

function resetRateLimit() {
  sessionLimiter.reset();
}

function checkLogRateLimit(ip, now = Date.now()) {
  return logLimiter.check(ip, now);
}

function resetLogRateLimit() {
  logLimiter.reset();
}

module.exports = {
  WINDOW_MS,
  MAX_PER_WINDOW,
  MAX_GLOBAL_PER_WINDOW,
  LOG_MAX_PER_WINDOW,
  LOG_MAX_GLOBAL_PER_WINDOW,
  checkRateLimit,
  resetRateLimit,
  checkLogRateLimit,
  resetLogRateLimit,
};
