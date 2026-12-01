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
      // token buckets: capacity = burst, perSec = sustained refill.
      // Message limits are per socket (per participant). Connection and upload limits are
      // per IP and sized so ~100 people behind one NAT address are not blocked.
      messages: { capacity: num(env.RATE_MSG_BURST, 12), perSec: num(env.RATE_MSG_PER_SEC, 2) },
      events: { capacity: 40, perSec: 10 },
      connections: { capacity: num(env.RATE_CONN_BURST, 150), perSec: num(env.RATE_CONN_PER_SEC, 5) },
      uploads: { capacity: num(env.RATE_UPLOAD_BURST, 30), perSec: num(env.RATE_UPLOAD_PER_SEC, 0.5) },
    },
    maxConnectionsPerIp: num(env.MAX_CONN_PER_IP, 250),
    maxConnections: num(env.MAX_CONNECTIONS, 1000), // global socket cap
    // Upload admission control: at most N files are received at once; the rest wait
    // (TCP backpressure, body not read) in a bounded queue, then get 503 + Retry-After.
    uploadConcurrency: num(env.UPLOAD_CONCURRENCY, 6),
    uploadConcurrencyPerIp: num(env.UPLOAD_CONCURRENCY_PER_IP, 4),
    uploadQueueMax: num(env.UPLOAD_QUEUE_MAX, 100),
    uploadQueueWaitMs: num(env.UPLOAD_QUEUE_WAIT_MS, 60000),
    minFreeDiskBytes: num(env.MIN_FREE_DISK_MB, env.VERCEL ? 32 : 512) * MB,
    presenceIntervalMs: 500, // participant-list broadcasts are coalesced to at most one per interval
    typingThrottleMs: 1000, // "is typing" relayed at most once per second per socket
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
