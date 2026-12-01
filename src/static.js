'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const gzip = promisify(zlib.gzip);
const TEXT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * Serves the app's text assets (HTML/CSS/JS/SVG) gzip-compressed from memory.
 * - Compressed once per file version (async, off the hot path), rebuilt when mtime/size change.
 * - `Cache-Control: no-cache` + strong ETag: browsers revalidate (cheap 304) and never run stale code.
 * - Already-compressed media and uploads are not handled here.
 */
function createStaticAssets({ publicDir, aliases = {} }) {
  const cache = new Map(); // absolute path -> Promise<entry>
  const root = path.resolve(publicDir) + path.sep;

  async function load(file, st) {
    const raw = await fsp.readFile(file);
    const gz = raw.length > 1024 ? await gzip(raw, { level: 9 }) : null;
    return {
      mtimeMs: st.mtimeMs,
      size: st.size,
      raw,
      gz: gz && gz.length < raw.length ? gz : null,
      etag: `"${crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 22)}"`,
      type: TEXT_TYPES[path.extname(file)],
    };
  }

  function resolve(urlPath) {
    if (aliases[urlPath]) return aliases[urlPath];
    let p;
    try {
      p = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath);
    } catch {
      return null;
    }
    if (p.includes('\0') || !TEXT_TYPES[path.extname(p)]) return null;
    const file = path.resolve(root, `.${p}`);
    return file.startsWith(root) && !path.basename(file).startsWith('.') ? file : null;
  }

  return async function staticAssets(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const file = resolve(req.path);
    if (!file) return next();
    let st;
    try {
      st = await fsp.stat(file);
      if (!st.isFile()) return next();
    } catch {
      return next();
    }
    let pending = cache.get(file);
    let entry = pending && (await pending.catch(() => null));
    if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
      pending = load(file, st);
      cache.set(file, pending);
      try {
        entry = await pending;
      } catch {
        cache.delete(file);
        return next();
      }
    }
    res.setHeader('Content-Type', entry.type);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', entry.etag);
    res.setHeader('Vary', 'Accept-Encoding');
    if (req.headers['if-none-match'] === entry.etag) return res.status(304).end();
    const useGzip = entry.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const body = useGzip ? entry.gz : entry.raw;
    if (useGzip) res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', body.length);
    if (req.method === 'HEAD') return res.end();
    res.end(body);
  };
}

module.exports = { createStaticAssets };
