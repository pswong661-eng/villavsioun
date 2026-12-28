'use strict';

const ALLOWED_HOSTS = new Set([
  'villavisoun.com',
  'www.villavisoun.com',
  'localhost',
  '127.0.0.1',
]);

const PROJECT_VERCEL_SUFFIX = '-eric-wongs-projects-cf3fc748.vercel.app';

function hostnameFromUrl(value) {
  if (!value || typeof value !== 'string') return '';
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function requestHost(req) {
  const headers = req.headers || {};
  const host = headers.host || headers.Host || '';
  return String(host).split(':')[0].toLowerCase();
}

function isProjectVercelHost(hostname) {
  if (!hostname) return false;
  if (hostname === 'villavsioun.vercel.app') return true;
  return hostname.startsWith('villavsioun-') && hostname.endsWith(PROJECT_VERCEL_SUFFIX);
}

function isAllowedHost(hostname) {
  if (!hostname) return false;
  if (ALLOWED_HOSTS.has(hostname)) return true;
  return isProjectVercelHost(hostname);
}

function requestOrigin(req) {
  const headers = req.headers || {};
  const origin = headers.origin || headers.Origin;
  if (origin) return String(origin);
  const referer = headers.referer || headers.referrer || headers.Referer;
  if (referer) return String(referer);
  return '';
}

function hasConciergeHeader(req) {
  const headers = req.headers || {};
  const value = headers['x-villa-concierge'] || headers['X-Villa-Concierge'];
  return String(value || '') === '1';
}

function isAllowedRequest(req) {
  if (!hasConciergeHeader(req)) return false;
  const source = requestOrigin(req);
  if (!source) return false;
  const originHost = hostnameFromUrl(source);
  if (!isAllowedHost(originHost)) return false;
  const host = requestHost(req);
  // Preview pages must call their own deployment host, not a lookalike origin.
  if (isProjectVercelHost(originHost) && host && originHost !== host) return false;
  return true;
}

function headerValue(headers, name) {
  const value = headers[name] || headers[name.toLowerCase()];
  return typeof value === 'string' ? value.trim() : '';
}

function clientIp(req) {
  const headers = req.headers || {};
  const vercelForwarded = headerValue(headers, 'x-vercel-forwarded-for');
  if (vercelForwarded) return vercelForwarded.split(',')[0].trim();
  const realIp = headerValue(headers, 'x-real-ip');
  if (realIp) return realIp;
  const forwarded = headerValue(headers, 'x-forwarded-for');
  if (forwarded) {
    const hops = forwarded.split(',').map((part) => part.trim()).filter(Boolean);
    // Prefer the hop nearest this server; the leftmost value is caller-controlled.
    if (hops.length) return hops[hops.length - 1];
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

module.exports = {
  ALLOWED_HOSTS,
  PROJECT_VERCEL_SUFFIX,
  hostnameFromUrl,
  isAllowedHost,
  isProjectVercelHost,
  requestOrigin,
  hasConciergeHeader,
  isAllowedRequest,
  clientIp,
};
