'use strict';

const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 6;
const MAX_GLOBAL_PER_WINDOW = 40;
const buckets = new Map();
let globalBucket = { start: 0, count: 0 };

function prune(now) {
  for (const [key, entry] of buckets) {
    if (now - entry.start >= WINDOW_MS) buckets.delete(key);
  }
}

function checkRateLimit(ip, now = Date.now()) {
  prune(now);
  if (!globalBucket.start || now - globalBucket.start >= WINDOW_MS) {
    globalBucket = { start: now, count: 0 };
  }
  if (globalBucket.count >= MAX_GLOBAL_PER_WINDOW) {
    const retryAfterSec = Math.max(1, Math.ceil((WINDOW_MS - (now - globalBucket.start)) / 1000));
    return { ok: false, remaining: 0, retryAfterSec };
  }
  const key = ip || 'unknown';
  const current = buckets.get(key);
  if (!current || now - current.start >= WINDOW_MS) {
    buckets.set(key, { start: now, count: 1 });
    globalBucket.count += 1;
    return { ok: true, remaining: MAX_PER_WINDOW - 1, retryAfterSec: 0 };
  }
  if (current.count >= MAX_PER_WINDOW) {
    const retryAfterSec = Math.max(1, Math.ceil((WINDOW_MS - (now - current.start)) / 1000));
    return { ok: false, remaining: 0, retryAfterSec };
  }
  current.count += 1;
  globalBucket.count += 1;
  return { ok: true, remaining: MAX_PER_WINDOW - current.count, retryAfterSec: 0 };
}

function resetRateLimit() {
  buckets.clear();
  globalBucket = { start: 0, count: 0 };
}

module.exports = {
  WINDOW_MS,
  MAX_PER_WINDOW,
  MAX_GLOBAL_PER_WINDOW,
  checkRateLimit,
  resetRateLimit,
};
