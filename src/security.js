'use strict';
const os = require('node:os');

/**
 * Host/Origin policy for a trusted-network demo.
 * - Host header must name localhost, one of this machine's addresses/hostnames,
 *   or an entry in ALLOWED_HOSTS (defends against DNS rebinding).
 * - Origin (when a browser sends one) must match the Host or ALLOWED_ORIGINS.
 */
function createOriginPolicy(config) {
  let cache = { at: 0, hosts: new Set() };

  function localHostnames() {
    const now = Date.now();
    if (now - cache.at < 10000) return cache.hosts;
    const hosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
    const hn = os.hostname().toLowerCase();
    hosts.add(hn);
    hosts.add(hn.endsWith('.local') ? hn : `${hn}.local`);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        hosts.add(a.family === 'IPv6' ? `[${a.address.toLowerCase()}]` : a.address);
      }
    }
    for (const h of config.allowedHosts) hosts.add(h);
    if (process.env.VERCEL) {
      for (const v of [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL]) {
        if (v) hosts.add(v.toLowerCase());
      }
    }
    cache = { at: now, hosts };
    return hosts;
  }

  function hostnameOf(hostHeader) {
    if (typeof hostHeader !== 'string' || !hostHeader) return null;
    try {
      return new URL(`http://${hostHeader}`).hostname.toLowerCase();
    } catch {
      return null;
    }
  }

  function isAllowedHost(hostHeader) {
    const name = hostnameOf(hostHeader);
    if (!name) return false;
    if (localHostnames().has(name)) return true;
    return Boolean(process.env.VERCEL) && name.endsWith('.vercel.app');
  }

  function isAllowedOrigin(origin, hostHeader) {
    if (origin === undefined) return true; // non-browser clients (curl, tests); browsers always send Origin cross-site
    if (typeof origin !== 'string') return false;
    if (config.allowedOrigins.includes(origin)) return true;
    try {
      const u = new URL(origin);
      return (u.protocol === 'http:' || u.protocol === 'https:') && u.host.toLowerCase() === String(hostHeader).toLowerCase();
    } catch {
      return false;
    }
  }

  function check(req) {
    if (!isAllowedHost(req.headers.host)) return 'Host not allowed';
    if (!isAllowedOrigin(req.headers.origin, req.headers.host)) return 'Origin not allowed';
    return null;
  }

  return { check, isAllowedHost, isAllowedOrigin };
}

function securityHeaders(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' blob: data:",
      "media-src 'self' blob:",
      "connect-src 'self' ws: wss:",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; ')
  );
  next();
}

module.exports = { createOriginPolicy, securityHeaders };
