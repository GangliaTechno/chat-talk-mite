'use strict';
const http = require('node:http');
const express = require('express');
const { Server } = require('socket.io');
const { loadConfig } = require('./config');
const { openDatabase, ensureDirs } = require('./database');
const { MessageStore, createMessagesRouter } = require('./messages');
const { createUploadRouter } = require('./uploads');
const { registerSocketHandlers } = require('./socket');
const { createOriginPolicy, securityHeaders } = require('./security');
const { RateLimiter } = require('./ratelimit');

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
  app.use(createUploadRouter({ store, config, log, broadcast: (m) => sockets.broadcastMessage(m) }));

  app.use(express.static(config.publicDir, { index: 'index.html', maxAge: 0, dotfiles: 'ignore' }));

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
  const connLimiter = new RateLimiter(config.rate.connections);
  const perIp = new Map();
  const io = new Server(server, {
    serveClient: true,
    maxHttpBufferSize: 64 * 1024, // text only; files go through HTTP uploads
    pingInterval: 10000,
    pingTimeout: 8000,
    cors: { origin: false },
    allowRequest: (req, cb) => {
      const problem = policy.check(req);
      if (problem) return cb(problem, false);
      const ip = req.socket.remoteAddress || 'unknown';
      if ((perIp.get(ip) || 0) >= config.maxConnectionsPerIp) return cb('Too many connections', false);
      if (!connLimiter.take(ip)) return cb('Too many connection attempts', false);
      cb(null, true);
    },
  });
  io.on('connection', (socket) => {
    const ip = socket.conn.remoteAddress || 'unknown';
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    socket.on('disconnect', () => {
      const n = (perIp.get(ip) || 1) - 1;
      if (n <= 0) perIp.delete(ip);
      else perIp.set(ip, n);
    });
  });
  sockets = registerSocketHandlers(io, { store, config, log });

  let closed = false;
  return {
    app, server, io, db, store, config,
    listen() {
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
      await new Promise((resolve) => io.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
      db.close();
    },
  };
}

module.exports = { createChatServer };
