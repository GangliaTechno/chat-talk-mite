'use strict';
// Runs the chat server in its own process for load testing and reports
// event-loop delay, CPU, memory and app metrics over IPC. Uses an isolated DATA_DIR.
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const appDir = process.env.APP_DIR || path.join(__dirname, '..', '..');
const { createChatServer } = require(path.join(appDir, 'src', 'app'));

const errors = { uncaught: 0, unhandled: 0, logged: [] };
process.on('uncaughtException', (e) => { errors.uncaught++; errors.logged.push(String(e && e.stack || e).slice(0, 300)); });
process.on('unhandledRejection', (e) => { errors.unhandled++; errors.logged.push(String(e && e.stack || e).slice(0, 300)); });

const serverErrors = [];
const chat = createChatServer({ port: 0, host: '127.0.0.1', dataDir: process.env.DATA_DIR, log: true });
// Capture server log lines (never contain message content) to count DB / server errors.
const origLog = console.log;
console.log = (...a) => {
  const line = a.join(' ');
  if (/error|SQLITE|locked|busy/i.test(line)) serverErrors.push(line.slice(0, 200));
};

const RES_MS = 1; // sampling timer; reported values have this subtracted (pure delay)
const loop = monitorEventLoopDelay({ resolution: RES_MS });
loop.enable();
let cpu0 = process.cpuUsage();
let t0 = performance.now();
let peakRss = 0;
let peakHeap = 0;
setInterval(() => {
  const m = process.memoryUsage();
  peakRss = Math.max(peakRss, m.rss);
  peakHeap = Math.max(peakHeap, m.heapUsed);
}, 250).unref();

function snapshot() {
  const cpu = process.cpuUsage(cpu0);
  const wallUs = (performance.now() - t0) * 1000;
  const mem = process.memoryUsage();
  const ms = (ns) => +Math.max(0, ns / 1e6 - RES_MS).toFixed(2);
  return {
    eventLoop: { p50: ms(loop.percentile(50)), p95: ms(loop.percentile(95)), p99: ms(loop.percentile(99)), max: ms(loop.max) },
    cpuPct: +(((cpu.user + cpu.system) / wallUs) * 100).toFixed(1),
    rssMB: +(mem.rss / 1048576).toFixed(1),
    heapMB: +(mem.heapUsed / 1048576).toFixed(1),
    peakRssMB: +(peakRss / 1048576).toFixed(1),
    peakHeapMB: +(peakHeap / 1048576).toFixed(1),
    connections: chat.io.engine.clientsCount,
    app: typeof chat.metrics?.snapshot === 'function' ? chat.metrics.snapshot() : null,
    serverErrors: serverErrors.length,
    serverErrorSamples: serverErrors.slice(0, 3),
    uncaught: errors.uncaught,
    unhandled: errors.unhandled,
    errorSamples: errors.logged.slice(0, 3),
  };
}

function reset() {
  loop.reset();
  cpu0 = process.cpuUsage();
  t0 = performance.now();
  peakRss = 0;
  peakHeap = 0;
  if (typeof chat.metrics?.reset === 'function') chat.metrics.reset();
}

process.on('message', async (m) => {
  const reply = (data) => process.send({ id: m.id, ...data });
  try {
    if (m.cmd === 'metrics') {
      if (m.gc && global.gc) { global.gc(); global.gc(); }
      const s = snapshot();
      if (m.reset) reset();
      reply(s);
    } else if (m.cmd === 'reset') {
      reset();
      reply({});
    } else if (m.cmd === 'seed') {
      const start = performance.now();
      const db = chat.db;
      for (let i = 0; i < m.count; i += 1000) {
        db.exec('BEGIN');
        for (let j = i; j < Math.min(m.count, i + 1000); j++) {
          chat.store.insertText({ clientMsgId: `seed_${j}_${process.pid}`, senderId: `seeder_${j % 50}xx`, senderName: `Seeder ${j % 50}`, content: `History message ${j} ${'lorem ipsum '.repeat(j % 8)}`, replyTo: null });
        }
        db.exec('COMMIT');
      }
      reply({ ms: performance.now() - start, count: chat.store.count() });
    } else if (m.cmd === 'explain') {
      const q = (sql, ...p) => chat.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...p).map((r) => r.detail);
      reply({
        latest: q('SELECT id FROM messages ORDER BY id DESC LIMIT 51'),
        before: q('SELECT id FROM messages WHERE id < ? ORDER BY id DESC LIMIT 51', 5000),
        after: q('SELECT id FROM messages WHERE id > ? ORDER BY id ASC LIMIT 201', 5000),
        byClientId: q('SELECT id FROM messages WHERE client_msg_id = ?', 'x'),
        attachment: q('SELECT * FROM attachments WHERE file_id = ?', 'x'),
        replyJoin: q('SELECT m.id FROM messages m LEFT JOIN messages r ON r.id = m.reply_to LEFT JOIN attachments a ON a.id = m.attachment_id WHERE m.id < ? ORDER BY m.id DESC LIMIT 51', 5000),
        pragmas: {
          journal_mode: chat.db.prepare('PRAGMA journal_mode').get().journal_mode,
          synchronous: chat.db.prepare('PRAGMA synchronous').get().synchronous,
          busy_timeout: Object.values(chat.db.prepare('PRAGMA busy_timeout').get())[0],
        },
      });
    } else if (m.cmd === 'dbcheck') {
      const db = chat.db;
      reply({
        messages: db.prepare('SELECT COUNT(*) n FROM messages').get().n,
        distinctClientIds: db.prepare('SELECT COUNT(DISTINCT client_msg_id) n FROM messages').get().n,
        attachments: db.prepare('SELECT COUNT(*) n FROM attachments').get().n,
        distinctFiles: db.prepare('SELECT COUNT(DISTINCT file_id) n FROM attachments').get().n,
      });
    } else if (m.cmd === 'close') {
      await chat.close();
      reply({});
      setTimeout(() => process.exit(0), 50);
    }
  } catch (err) {
    reply({ error: err.message });
  }
});

chat.listen().then(({ port }) => process.send({ type: 'ready', port }));
void origLog;
