'use strict';

const CACHE_TTL_MS = 5 * 60 * 1000;
const VIENTIANE_OFFSET_MS = 7 * 60 * 60 * 1000;

let cache = {
  url: '',
  fetchedAt: 0,
  nights: null,
  ok: false,
};

function unfoldIcal(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n[ \t]/g, '');
}

function parseIcalDate(rawValue, params) {
  const value = String(rawValue || '').trim();
  const isDateOnly = (params.VALUE || '').toUpperCase() === 'DATE' || /^\d{8}$/.test(value);
  if (isDateOnly) {
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(4, 6));
    const day = Number(value.slice(6, 8));
    if (!year || !month || !day) return null;
    return { year, month, day, dateOnly: true };
  }

  const match = value.match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/
  );
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const isUtc = Boolean(match[7]);
  const tzid = params.TZID || '';

  let utcMs;
  if (isUtc) {
    utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  } else if (!tzid || tzid === 'Asia/Vientiane' || tzid === 'Asia/Bangkok') {
    utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - VIENTIANE_OFFSET_MS;
  } else {
    utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  }

  const local = new Date(utcMs + VIENTIANE_OFFSET_MS);
  return {
    year: local.getUTCFullYear(),
    month: local.getUTCMonth() + 1,
    day: local.getUTCDate(),
    dateOnly: false,
  };
}

function ymd(parts) {
  const month = String(parts.month).padStart(2, '0');
  const day = String(parts.day).padStart(2, '0');
  return `${parts.year}-${month}-${day}`;
}

function addDays(parts, days) {
  const utc = Date.UTC(parts.year, parts.month - 1, parts.day + days);
  const date = new Date(utc);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function compareYmd(a, b) {
  return a.localeCompare(b);
}

function nightsFromRange(start, end) {
  if (!start) return [];
  let endExclusive = end;
  if (!endExclusive) {
    endExclusive = addDays(start, 1);
  } else if (!endExclusive.dateOnly && ymd(endExclusive) === ymd(start)) {
    endExclusive = addDays(start, 1);
  } else if (!endExclusive.dateOnly) {
    // Checkout morning still occupies the previous night only; the checkout date itself is free.
    endExclusive = {
      year: endExclusive.year,
      month: endExclusive.month,
      day: endExclusive.day,
      dateOnly: true,
    };
  }

  const nights = [];
  let cursor = { year: start.year, month: start.month, day: start.day };
  let guard = 0;
  while (compareYmd(ymd(cursor), ymd(endExclusive)) < 0 && guard < 400) {
    nights.push(ymd(cursor));
    cursor = addDays(cursor, 1);
    guard += 1;
  }
  return nights;
}

function parseProperty(line) {
  const colon = line.indexOf(':');
  if (colon < 0) return null;
  const left = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const parts = left.split(';');
  const name = parts[0].toUpperCase();
  const params = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1);
  }
  return { name, params, value };
}

function looksLikeIcal(text) {
  return /BEGIN:VCALENDAR/i.test(String(text || ''));
}

function parseBookedNights(icalText) {
  const unfolded = unfoldIcal(icalText);
  const lines = unfolded.split('\n');
  const nights = new Set();
  let event = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === 'BEGIN:VEVENT') {
      event = { status: '', start: null, end: null };
      continue;
    }
    if (line === 'END:VEVENT') {
      if (event && event.status !== 'CANCELLED' && event.start) {
        for (const night of nightsFromRange(event.start, event.end)) {
          nights.add(night);
        }
      }
      event = null;
      continue;
    }
    if (!event) continue;
    const prop = parseProperty(line);
    if (!prop) continue;
    if (prop.name === 'STATUS') event.status = prop.value.trim().toUpperCase();
    if (prop.name === 'DTSTART') event.start = parseIcalDate(prop.value, prop.params);
    if (prop.name === 'DTEND') event.end = parseIcalDate(prop.value, prop.params);
  }

  return Array.from(nights).sort();
}

function resetIcalCache() {
  cache = { url: '', fetchedAt: 0, nights: null, ok: false };
}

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

async function loadBookedNights(icalUrl, fetchImpl = fetch, now = Date.now(), timeoutMs = 4000) {
  if (!icalUrl) {
    return {
      ok: false,
      source: 'unset',
      nights: [],
      message: 'availability must be confirmed with Eric',
    };
  }

  if (
    cache.ok &&
    cache.url === icalUrl &&
    cache.nights &&
    now - cache.fetchedAt < CACHE_TTL_MS
  ) {
    return {
      ok: true,
      source: 'cache',
      nights: cache.nights,
      message: '',
    };
  }

  try {
    const response = await fetchWithTimeout(fetchImpl, icalUrl, {
      method: 'GET',
      headers: { Accept: 'text/calendar, text/plain, */*' },
    }, timeoutMs);
    if (!response.ok) {
      throw new Error(`iCal HTTP ${response.status}`);
    }
    const text = await response.text();
    if (!looksLikeIcal(text)) {
      throw new Error('iCal response was not a calendar feed');
    }
    const nights = parseBookedNights(text);
    cache = { url: icalUrl, fetchedAt: now, nights, ok: true };
    return { ok: true, source: 'fetch', nights, message: '' };
  } catch (error) {
    console.error('Airbnb iCal fetch failed', error && error.message ? error.message : error);
    return {
      ok: false,
      source: 'error',
      nights: [],
      message: 'availability must be confirmed with Eric',
    };
  }
}

module.exports = {
  CACHE_TTL_MS,
  unfoldIcal,
  parseIcalDate,
  looksLikeIcal,
  parseBookedNights,
  loadBookedNights,
  resetIcalCache,
};
