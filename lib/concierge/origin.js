'use strict';

const ALLOWED_HOSTS = new Set([
  'villavisoun.com',
  'www.villavisoun.com',
  'localhost',
  '127.0.0.1',
]);

function hostnameFromUrl(value) {
  if (!value || typeof value !== 'string') return '';
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isAllowedHost(hostname) {
  if (!hostname) return false;
  if (ALLOWED_HOSTS.has(hostname)) return true;
  // Only this Vercel project's hosts, not every *.vercel.app site.
  return hostname === 'villavsioun.vercel.app' || (
    hostname.startsWith('villavsioun-') && hostname.endsWith('.vercel.app')
  );
}

function requestOrigin(req) {
  const headers = req.headers || {};
  const origin = headers.origin || headers.Origin;
  if (origin) return String(origin);
  const referer = headers.referer || headers.referrer || headers.Referer;
  if (referer) return String(referer);
  return '';
}

function isAllowedRequest(req) {
  const source = requestOrigin(req);
  if (!source) return false;
  return isAllowedHost(hostnameFromUrl(source));
}

function clientIp(req) {
  const headers = req.headers || {};
  const forwarded = headers['x-forwarded-for'] || headers['X-Forwarded-For'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  const realIp = headers['x-real-ip'] || headers['X-Real-Ip'];
  if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

module.exports = {
  ALLOWED_HOSTS,
  hostnameFromUrl,
  isAllowedHost,
  requestOrigin,
  isAllowedRequest,
  clientIp,
};
