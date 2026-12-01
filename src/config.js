'use strict';
const os = require('node:os');
const path = require('node:path');

const MB = 1024 * 1024;

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Build runtime configuration from environment variables, with optional
 * overrides (used by tests to isolate data directories and tune limits).
 */
function loadConfig(overrides = {}) {
  const env = process.env;
  const defaultDataDir = env.VERCEL
    ? path.join(os.tmpdir(), 'chat-talk-mite')
    : path.join(__dirname, '..', 'data');
  const dataDir = path.resolve(overrides.dataDir || env.DATA_DIR || defaultDataDir);
  const base = {
    port: overrides.port ?? num(env.PORT, 3000),
    host: overrides.host || env.HOST || '127.0.0.1',
    dataDir,
    dbPath: path.join(dataDir, 'chat.db'),
    uploadDir: path.join(dataDir, 'uploads'),
    tmpDir: path.join(dataDir, 'uploads', '.tmp'),
    publicDir: path.join(__dirname, '..', 'public'),
    // Extra origins/hosts permitted besides localhost and this machine's own addresses.
    allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    allowedHosts: (env.ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    maxFileBytes: num(env.MAX_FILE_MB, 25) * MB,
    storageQuotaBytes: num(env.STORAGE_QUOTA_MB, 5120) * MB,
    uploadBytesPerHourPerIp: num(env.UPLOAD_QUOTA_MB_PER_HOUR, 1024) * MB,
    rate: {
      // token buckets: capacity = burst, perSec = sustained refill
      messages: { capacity: num(env.RATE_MSG_BURST, 12), perSec: num(env.RATE_MSG_PER_SEC, 2) },
      events: { capacity: 40, perSec: 10 },
      connections: { capacity: num(env.RATE_CONN_BURST, 30), perSec: 1 },
      uploads: { capacity: num(env.RATE_UPLOAD_BURST, 10), perSec: 0.2 },
    },
    maxConnectionsPerIp: num(env.MAX_CONN_PER_IP, 50),
    leaveGraceMs: 2500,
    log: overrides.log ?? true,
  };
  const merged = { ...base, ...overrides, rate: { ...base.rate, ...(overrides.rate || {}) } };
  merged.dbPath = path.join(merged.dataDir, 'chat.db');
  merged.uploadDir = path.join(merged.dataDir, 'uploads');
  merged.tmpDir = path.join(merged.uploadDir, '.tmp');
  return merged;
}

module.exports = { loadConfig, MB };
