'use strict';
const http = require('node:http');
const fsp = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const { Server } = require('socket.io');
const { loadConfig } = require('./config');
const { openDatabase, ensureDirs } = require('./database');
const { MessageStore, createMessagesRouter } = require('./messages');
const { createUploadRouter } = require('./uploads');
const { registerSocketHandlers } = require('./socket');
const { createOriginPolicy, securityHeaders } = require('./security');
const { RateLimiter } = require('./ratelimit');
const { Metrics } = require('./metrics');
const { createStaticAssets } = require('./static');

const SOCKET_IO_CLIENT = path.join(path.dirname(require.resolve('socket.io/package.json')), 'client-dist', 'socket.io.min.js');

/** Remove leftovers of interrupted uploads. Only the temp folder is touched; attached files live elsewhere. */
async function sweepTmp(tmpDir) {
  try {
    const names = await fsp.readdir(tmpDir);
    await Promise.all(names.map((n) => fsp.rm(path.join(tmpDir, n), { force: true, recursive: true })));
    return names.length;
  } catch {
    return 0;
  }
}

/**
 * Create the chat server (HTTP + Socket.IO + SQLite). Used by server.js and tests.
 */
function createChatServer(overrides = {}) {
  const config = loadConfig(overrides);
  const log = config.log ? (msg) => console.log(`[${new Date().toISOString()}] ${msg}`) : () => {};
  ensureDirs(config);
  const db = openDatabase(config.dbPath);
  const store = new MessageStore(db);
  const policy = createOriginPolicy(config);
  const metrics = new Metrics();
  const swept = sweepTmp(config.tmpDir);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(securityHeaders);
  app.use((req, res, next) => {
    const problem = policy.check(req);
    if (problem) return res.status(403).type('text/plain').send(problem);
    next();
  });

  app.get('/api/health', (_req, res) => res.json({ ok: true, messages: store.count() }));
  app.use(createMessagesRouter(store));

  let sockets; // assigned after io is created
  app.use(createUploadRouter({ store, config, log, metrics, broadcast: (m) => sockets.broadcastMessage(m) }));

  app.use(createStaticAssets({ publicDir: config.publicDir, aliases: { '/vendor/socket.io.min.js': SOCKET_IO_CLIENT } }));
  app.use(express.static(config.publicDir, { index: false, maxAge: 0, dotfiles: 'ignore', cacheControl: true }));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500 && status !== 507) log(`http error: ${err.message}`);
    if (!res.headersSent) {
      res.removeHeader('Content-Disposition');
      res.status(status).json({ error: status >= 500 && !err.expose ? 'Server error' : err.message });
    }
  });

  const server = http.createServer(app);
  server.keepAliveTimeout = 30000; // reuse connections between page assets / history requests
  server.headersTimeout = 35000; // must exceed keepAliveTimeout
  server.requestTimeout = 10 * 60 * 1000; // a 25 MB upload over congested Wi-Fi can take minutes
  const connLimiter = new RateLimiter(config.rate.connections);
  const perIp = new Map();
  let totalSockets = 0;
  const io = new Server(server, {
    serveClient: false, // served compressed from /vendor/socket.io.min.js instead
    maxHttpBufferSize: 64 * 1024, // text only; files go through HTTP uploads
    perMessageDeflate: false, // chat events are small; compression would cost more CPU than it saves
    pingInterval: 20000, // tolerant of brief Wi-Fi stalls and phone sleep; dead peers drop within ~45 s
    pingTimeout: 25000,
    connectTimeout: 20000,
    cors: { origin: false },
    allowRequest: (req, cb) => {
      const problem = policy.check(req);
      if (problem) return cb(problem, false);
      const ip = req.socket.remoteAddress || 'unknown';
      if (totalSockets >= config.maxConnections) return cb('Server is full', false);
      if ((perIp.get(ip) || 0) >= config.maxConnectionsPerIp) return cb('Too many connections', false);
      if (!connLimiter.take(ip)) return cb('Too many connection attempts', false);
      cb(null, true);
    },
  });
  io.on('connection', (socket) => {
    const ip = socket.conn.remoteAddress || 'unknown';
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    totalSockets++;
    socket.on('disconnect', () => {
      totalSockets--;
      const n = (perIp.get(ip) || 1) - 1;
      if (n <= 0) perIp.delete(ip);
      else perIp.set(ip, n);
    });
  });
  sockets = registerSocketHandlers(io, { store, config, log, metrics });

  let closed = false;
  return {
    app, server, io, db, store, config, metrics,
    async listen() {
      const removed = await swept;
      if (removed) log(`removed ${removed} incomplete upload(s) from a previous run`);
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      sockets.close();
      // Every acknowledged message is already committed (persist-then-ack), so closing is safe.
      await new Promise((resolve) => io.close(() => resolve()));
      server.closeIdleConnections?.();
      const serverClosed = new Promise((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
      // Give in-flight HTTP requests (e.g. downloads) a moment, then force-close.
      const grace = setTimeout(() => server.closeAllConnections?.(), 3000);
      await serverClosed;
      clearTimeout(grace);
      db.close();
    },
  };
}

module.exports = { createChatServer };
