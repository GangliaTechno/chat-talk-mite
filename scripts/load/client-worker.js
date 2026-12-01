'use strict';
// A pool of simulated chat participants (one Socket.IO connection each), driven over IPC.
const path = require('node:path');
const appDir = process.env.APP_DIR || path.join(__dirname, '..', '..');
const { io } = require(path.join(appDir, 'node_modules', 'socket.io-client'));

const URL_ = process.env.TARGET_URL;
const now = () => performance.timeOrigin + performance.now();
const users = new Map();
let deliveries = [];
let ackLat = [];
let acked = [];
let failures = [];
const unexpected = [];
let seq = 0;

function parseTs(content) {
  if (typeof content !== 'string' || !content.startsWith('T:')) return null;
  return Number(content.split(':')[1]);
}

function connectUser(u) {
  const t0 = now();
  return new Promise((resolve, reject) => {
    const s = io(URL_, { transports: ['websocket'], reconnection: false, forceNew: true, timeout: 30000 });
    u.socket = s;
    u.closing = false;
    const onMessage = (m) => {
      const c = (u.seen.get(m.id) || 0) + 1;
      u.seen.set(m.id, c);
      if (m.id > u.lastId) u.lastId = m.id;
      if (c === 1) {
        const ts = parseTs(m.content);
        if (ts) deliveries.push(now() - ts);
      }
    };
    s.on('message:new', onMessage);
    s.on('message:batch', (list) => list.forEach(onMessage)); // newer servers coalesce bursts
    s.on('disconnect', (reason) => { if (!u.closing) unexpected.push(`${u.key}:${reason}`); });
    s.once('connect_error', (e) => reject(e));
    s.once('connect', async () => {
      try {
        const r = await s.timeout(30000).emitWithAck('join', { clientId: u.clientId, name: u.name });
        if (!r.ok) return reject(new Error(r.error));
        resolve(now() - t0);
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function sendOne(u) {
  const ts = now();
  const clientMsgId = `lt_${process.pid}_${u.key}_${++seq}`;
  try {
    const r = await u.socket.timeout(30000).emitWithAck('message:send', { clientMsgId, content: `T:${ts}:${u.key}:${seq}` });
    if (r.ok) {
      ackLat.push(now() - ts);
      acked.push(r.message.id);
    } else failures.push(r.error);
  } catch {
    failures.push('ack timeout');
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function syncHistory(u) {
  let cursor = u.lastId;
  for (;;) {
    const res = await fetch(`${URL_}/api/messages?after=${cursor}&limit=200`);
    const body = await res.json();
    for (const m of body.messages) u.synced.add(m.id);
    if (body.messages.length) cursor = body.messages.at(-1).id;
    if (!body.hasMore) break;
  }
}

const handlers = {
  async connect({ users: list, spreadMs = 0 }) {
    const times = [];
    let failed = 0;
    const errs = [];
    await Promise.all(list.map(async (spec) => {
      const u = { ...spec, seen: new Map(), synced: new Set(), lastId: 0, socket: null };
      users.set(u.key, u);
      if (spreadMs) await delay(Math.random() * spreadMs);
      try {
        times.push(await connectUser(u));
      } catch (e) {
        failed++;
        errs.push(e.message);
      }
    }));
    return { times, failed, errs: errs.slice(0, 3) };
  },
  async round({ spreadMs = 0, fraction = 1 }) {
    await Promise.all([...users.values()].filter(() => Math.random() < fraction).map(async (u) => {
      if (spreadMs) await delay(Math.random() * spreadMs);
      await sendOne(u);
    }));
    return {};
  },
  async sustain({ intervalMs, durationMs, typing = false }) {
    const end = Date.now() + durationMs;
    await Promise.all([...users.values()].map(async (u) => {
      await delay(Math.random() * intervalMs);
      while (Date.now() < end) {
        if (typing) {
          u.socket.emit('typing', { typing: true });
          await delay(300);
        }
        await sendOne(u);
        await delay(intervalMs - (typing ? 300 : 0));
      }
    }));
    return {};
  },
  async collect() {
    const out = { deliveries, ackLat, acked, failures };
    deliveries = [];
    ackLat = [];
    acked = [];
    failures = [];
    return out;
  },
  async verify({ ids }) {
    let missing = 0;
    let dups = 0;
    let usersMissing = 0;
    let delivered = 0;
    for (const u of users.values()) {
      let um = 0;
      for (const id of ids) {
        const c = u.seen.get(id) || 0;
        if (c > 1) dups += c - 1;
        if (c >= 1 || u.synced.has(id)) delivered++;
        else um++;
      }
      missing += um;
      if (um) usersMissing++;
    }
    return { missing, dups, usersMissing, delivered };
  },
  async resetSeen() {
    for (const u of users.values()) { u.seen.clear(); u.synced.clear(); }
    return {};
  },
  async disconnectAll() {
    for (const u of users.values()) { u.closing = true; u.socket?.close(); }
    return {};
  },
  async reconnectAll({ spreadMs = 0 }) {
    const times = [];
    let failed = 0;
    await Promise.all([...users.values()].map(async (u) => {
      await delay(Math.random() * spreadMs);
      const t0 = now();
      try {
        await connectUser(u);
        await syncHistory(u);
        times.push(now() - t0);
      } catch {
        failed++;
      }
    }));
    return { times, failed };
  },
  async status() {
    let connected = 0;
    for (const u of users.values()) if (u.socket?.connected) connected++;
    return { connected, unexpected: unexpected.length, unexpectedSamples: unexpected.slice(0, 5) };
  },
  async close() {
    for (const u of users.values()) { u.closing = true; u.socket?.close(); }
    setTimeout(() => process.exit(0), 50);
    return {};
  },
};

process.on('message', async (m) => {
  try {
    const result = await handlers[m.cmd](m);
    process.send({ id: m.id, ...result });
  } catch (e) {
    process.send({ id: m.id, error: e.message });
  }
});
