'use strict';
/**
 * Repeatable load / stress test for the chat server.
 *
 *   npm run load-test                 full suite (~10 min: 2-min sustained + 5-min stability)
 *   npm run benchmark                 quick suite (~2 min, shortened sustained/stability)
 *   node scripts/load-test.js --only=burst,users100 [--quick] [--out=file.json]
 *
 * Every scenario starts a fresh server process on an isolated temporary data
 * directory (demo data is never touched). Simulated users are spread across
 * several worker processes so client-side parsing does not distort server numbers.
 *
 * All simulated users share 127.0.0.1, so per-IP connection/upload limits are
 * raised for the test via environment variables (each real participant has
 * their own IP on Wi-Fi). Per-socket message rate limits stay at their defaults.
 */
const { fork } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const argv = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? true];
}));
const QUICK = Boolean(argv.quick);
const APP_DIR = path.resolve(argv.app || path.join(__dirname, '..'));
const WORKERS = Number(argv.workers || Math.max(2, Math.min(6, os.cpus().length - 2)));
const { io } = require(path.join(APP_DIR, 'node_modules', 'socket.io-client'));

const LOAD_ENV = {
  RATE_CONN_BURST: '100000', // single host simulates many devices
  MAX_CONN_PER_IP: '100000',
  RATE_UPLOAD_BURST: '1000',
  UPLOAD_CONCURRENCY_PER_IP: '64',
  UPLOAD_QUOTA_MB_PER_HOUR: '100000',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.timeOrigin + performance.now();

function stats(arr) {
  if (!arr.length) return { n: 0 };
  const s = Float64Array.from(arr).sort();
  const p = (q) => +s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(2);
  return { n: s.length, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: +s[s.length - 1].toFixed(2) };
}

let rpcId = 0;
function rpc(child, cmd, payload = {}) {
  return new Promise((resolve, reject) => {
    const id = ++rpcId;
    const onMsg = (m) => {
      if (m.id !== id) return;
      child.off('message', onMsg);
      if (m.error) reject(new Error(`${cmd}: ${m.error}`));
      else resolve(m);
    };
    child.on('message', onMsg);
    child.send({ id, cmd, ...payload });
  });
}

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-load-'));
  const env = { ...process.env, ...LOAD_ENV, DATA_DIR: dataDir, APP_DIR };
  const execArgv = ['--expose-gc', ...(argv.prof ? ['--cpu-prof', `--cpu-prof-dir=${path.resolve(String(argv.prof))}`] : [])];
  const server = fork(path.join(__dirname, 'load', 'server-process.js'), [], { env, execArgv });
  const port = await new Promise((resolve, reject) => {
    server.once('message', (m) => (m.type === 'ready' ? resolve(m.port) : reject(new Error('server failed'))));
    server.once('exit', () => reject(new Error('server exited')));
  });
  const url = `http://127.0.0.1:${port}`;
  const workers = Array.from({ length: WORKERS }, () => fork(path.join(__dirname, 'load', 'client-worker.js'), [], { env: { ...env, TARGET_URL: url } }));
  const ctx = {
    url, server, workers, dataDir, userCount: 0,
    all: (cmd, payload) => Promise.all(workers.map((w) => rpc(w, cmd, payload))),
    async connect(n, spreadMs = 0) {
      const lists = workers.map(() => []);
      for (let i = 0; i < n; i++) {
        const k = ctx.userCount++;
        lists[k % WORKERS].push({ key: `u${k}`, name: `User ${k}`, clientId: `load_client_${k}_${crypto.randomBytes(4).toString('hex')}` });
      }
      const t0 = now();
      const res = await Promise.all(workers.map((w, i) => rpc(w, 'connect', { users: lists[i], spreadMs })));
      return {
        connect: stats(res.flatMap((r) => r.times)),
        failed: res.reduce((a, r) => a + r.failed, 0),
        errs: res.flatMap((r) => r.errs).slice(0, 3),
        wallMs: Math.round(now() - t0),
      };
    },
    metrics: (opts = {}) => rpc(server, 'metrics', opts),
    async collect() {
      const res = await ctx.all('collect');
      return {
        deliveries: res.flatMap((r) => r.deliveries),
        ackLat: res.flatMap((r) => r.ackLat),
        acked: res.flatMap((r) => r.acked),
        failures: res.flatMap((r) => r.failures),
      };
    },
    async verify(ids) {
      const res = await ctx.all('verify', { ids });
      return res.reduce((a, r) => ({
        missing: a.missing + r.missing, dups: a.dups + r.dups, usersMissing: a.usersMissing + r.usersMissing, delivered: a.delivered + r.delivered,
      }), { missing: 0, dups: 0, usersMissing: 0, delivered: 0 });
    },
    async status() {
      const res = await ctx.all('status');
      return { connected: res.reduce((a, r) => a + r.connected, 0), unexpectedDisconnects: res.reduce((a, r) => a + r.unexpected, 0), samples: res.flatMap((r) => r.unexpectedSamples).slice(0, 3) };
    },
    /** Run a messaging workload and return delivery/ack/loss/dup + server metrics. */
    async measure(run) {
      await ctx.all('collect');
      await ctx.all('resetSeen');
      await rpc(server, 'reset');
      const t0 = now();
      await run();
      await sleep(750); // let in-flight deliveries land
      const wallS = (now() - t0) / 1000;
      const c = await ctx.collect();
      const v = await ctx.verify(c.acked);
      const st = await ctx.status();
      const m = await ctx.metrics();
      const db = await rpc(server, 'dbcheck');
      return {
        sent: c.acked.length + c.failures.length,
        persisted: c.acked.length,
        sendFailures: c.failures.length,
        failureSamples: [...new Set(c.failures)].slice(0, 3),
        expectedDeliveries: c.acked.length * st.connected,
        delivered: v.delivered,
        missing: v.missing,
        duplicates: v.dups,
        ack: stats(c.ackLat),
        delivery: stats(c.deliveries),
        throughput: { msgPerSec: +(c.acked.length / wallS).toFixed(1), deliveriesPerSec: Math.round(v.delivered / wallS) },
        connected: st.connected,
        unexpectedDisconnects: st.unexpectedDisconnects,
        dbRows: db.messages,
        dbDuplicateClientIds: db.messages - db.distinctClientIds,
        server: m,
      };
    },
    async close() {
      await Promise.all(workers.map((w) => rpc(w, 'close').catch(() => {})));
      await rpc(server, 'close').catch(() => {});
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
  return ctx;
}

// ---------- File helpers ----------
function makeFile(kind, bytes, i) {
  const body = crypto.randomBytes(bytes);
  if (kind === 'png') {
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(body, 0);
    body.writeUInt32BE(1600, 16);
    body.writeUInt32BE(900, 20);
    return { name: `photo-${i}.png`, body };
  }
  if (kind === 'jpg') {
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]).copy(body, 0);
    return { name: `camera-${i}.jpg`, body };
  }
  if (kind === 'pdf') { Buffer.from('%PDF-1.7\n').copy(body, 0); return { name: `slides-${i}.pdf`, body }; }
  if (kind === 'docx') { Buffer.from([0x50, 0x4b, 3, 4]).copy(body, 0); return { name: `report-${i}.docx`, body }; }
  if (kind === 'mp4') { Buffer.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]).copy(body, 0); return { name: `clip-${i}.mp4`, body }; }
  throw new Error(kind);
}
const MIXED = [['png', 0.05], ['jpg', 0.3], ['pdf', 0.8], ['docx', 1.5], ['png', 3], ['pdf', 5], ['jpg', 8], ['mp4', 12], ['docx', 18], ['mp4', 24]];

async function uploadFile(url, f, i) {
  const form = new FormData();
  form.append('clientMsgId', `upl_${process.pid}_${i}_${crypto.randomBytes(4).toString('hex')}`);
  form.append('senderId', `load_uploader_${i}`);
  form.append('senderName', `Uploader ${i}`);
  form.append('caption', '');
  form.append('file', new Blob([f.body]), f.name);
  const t0 = now();
  for (let attempt = 0; attempt < 10; attempt++) {
    const res = await fetch(`${url}/api/upload`, { method: 'POST', body: form });
    const body = await res.json().catch(() => ({}));
    if (res.status === 201 || res.status === 200) return { ms: now() - t0, id: body.message.id, url: body.message.attachment.url, bytes: f.body.length, sha: crypto.createHash('sha256').update(f.body).digest('hex'), retries: attempt };
    if (res.status === 429 || res.status === 503) {
      await sleep(Number(res.headers.get('retry-after') || 1) * 1000);
      continue;
    }
    return { ms: now() - t0, error: `${res.status} ${body.error}` };
  }
  return { error: 'gave up after retries' };
}

async function download(url, file) {
  const t0 = now();
  const res = await fetch(`${url}${file.url}`);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of res.body) { hash.update(chunk); bytes += chunk.length; }
  return { ms: now() - t0, ok: res.status === 200 && hash.digest('hex') === file.sha && bytes === file.bytes, bytes };
}

async function uploadAll(url, specs, offset = 0) {
  const files = specs.map(([k, mb], i) => makeFile(k, Math.round(mb * 1048576), i + offset));
  const t0 = now();
  const results = await Promise.all(files.map((f, i) => uploadFile(url, f, i + offset)));
  const wall = (now() - t0) / 1000;
  const totalMB = files.reduce((a, f) => a + f.body.length, 0) / 1048576;
  return { results, summary: { files: files.length, totalMB: +totalMB.toFixed(1), wallS: +wall.toFixed(2), MBps: +(totalMB / wall).toFixed(1), perFile: stats(results.filter((r) => !r.error).map((r) => r.ms)), errors: results.filter((r) => r.error).map((r) => r.error), retries: results.reduce((a, r) => a + (r.retries || 0), 0) } };
}

// ---------- Scenarios ----------
async function usersScenario(n) {
  const ctx = await setup();
  try {
    const join = await ctx.connect(n, 3000);
    const msg = await ctx.measure(async () => {
      for (let r = 0; r < 3; r++) await ctx.all('round', { spreadMs: 2000 });
    });
    return { users: n, join, ...msg };
  } finally { await ctx.close(); }
}

const SCENARIOS = {
  baseline10: async () => {
    const ctx = await setup();
    try {
      const join = await ctx.connect(10, 500);
      const msg = await ctx.measure(async () => { for (let r = 0; r < 5; r++) { await ctx.all('round', { spreadMs: 200 }); await sleep(300); } });
      return { users: 10, join, ...msg };
    } finally { await ctx.close(); }
  },
  users100: () => usersScenario(100),
  users150: () => usersScenario(150),
  users200: () => usersScenario(200),
  massJoin: async () => {
    const ctx = await setup();
    try {
      await ctx.metrics({ reset: true });
      const join = await ctx.connect(100, 5000);
      const joinServer = await ctx.metrics();
      const msg = await ctx.measure(() => ctx.all('round', { spreadMs: 1000 }));
      return { users: 100, join, joinServer, ...msg };
    } finally { await ctx.close(); }
  },
  burst: async () => {
    const ctx = await setup();
    try {
      const join = await ctx.connect(100, 2000);
      const msg = await ctx.measure(() => ctx.all('round', { spreadMs: 0 }));
      return { users: 100, join, ...msg };
    } finally { await ctx.close(); }
  },
  burst200: async () => {
    const ctx = await setup();
    try {
      const join = await ctx.connect(200, 3000);
      const msg = await ctx.measure(() => ctx.all('round', { spreadMs: 0 }));
      return { users: 200, join, ...msg };
    } finally { await ctx.close(); }
  },
  sustained: async () => {
    const ctx = await setup();
    try {
      const join = await ctx.connect(100, 2000);
      const before = await ctx.metrics({ gc: true });
      const durationMs = QUICK ? 30000 : 120000;
      const msg = await ctx.measure(() => ctx.all('sustain', { intervalMs: 5000, durationMs }));
      const after = await ctx.metrics({ gc: true });
      return { users: 100, durationS: durationMs / 1000, join, ...msg, heapAfterGcMB: { before: before.heapMB, after: after.heapMB }, rssMB: { before: before.rssMB, after: after.rssMB } };
    } finally { await ctx.close(); }
  },
  files: async () => {
    const ctx = await setup();
    try {
      await ctx.connect(10, 500);
      await ctx.all('resetSeen');
      await ctx.metrics({ reset: true });
      const up = await uploadAll(ctx.url, MIXED);
      await sleep(500);
      const ok = up.results.filter((r) => !r.error);
      const v = await ctx.verify(ok.map((r) => r.id));
      const t0 = now();
      const dls = await Promise.all(ok.map((f) => download(ctx.url, f)));
      const dlWall = (now() - t0) / 1000;
      const dlMB = dls.reduce((a, d) => a + d.bytes, 0) / 1048576;
      const m = await ctx.metrics();
      const db = await rpc(ctx.server, 'dbcheck');
      const stored = fs.readdirSync(path.join(ctx.dataDir, 'uploads')).filter((f) => !f.startsWith('.')).length;
      const tmpLeft = fs.readdirSync(path.join(ctx.dataDir, 'uploads', '.tmp')).length;
      return {
        upload: up.summary,
        broadcast: { expected: ok.length * 10, ...v },
        download: { files: dls.length, intact: dls.filter((d) => d.ok).length, MBps: +(dlMB / dlWall).toFixed(1), perFile: stats(dls.map((d) => d.ms)) },
        storedFiles: stored, attachmentRows: db.attachments, tmpLeft, server: m,
      };
    } finally { await ctx.close(); }
  },
  mixed: async () => {
    const ctx = await setup();
    try {
      const join = await ctx.connect(100, 2000);
      const durationMs = QUICK ? 30000 : 60000;
      let up1; let up2; let dls = [];
      const msg = await ctx.measure(async () => {
        const chat = ctx.all('sustain', { intervalMs: 5000, durationMs });
        const files = (async () => {
          await sleep(3000);
          up1 = await uploadAll(ctx.url, MIXED.slice(4), 0);
          const ok = up1.results.filter((r) => !r.error);
          // every uploaded file downloaded by 5 participants at once, while a second wave uploads
          [dls, up2] = await Promise.all([
            Promise.all(ok.flatMap((f) => Array.from({ length: 5 }, () => download(ctx.url, f)))),
            uploadAll(ctx.url, MIXED.slice(5), 100),
          ]);
        })();
        await Promise.all([chat, files]);
      });
      return {
        users: 100, durationS: durationMs / 1000, join, ...msg,
        uploads: { wave1: up1.summary, wave2: up2.summary },
        downloads: { n: dls.length, intact: dls.filter((d) => d.ok).length, perFile: stats(dls.map((d) => d.ms)) },
      };
    } finally { await ctx.close(); }
  },
  reconnect: async () => {
    const ctx = await setup();
    try {
      const join = await ctx.connect(100, 2000);
      await ctx.all('resetSeen');
      await ctx.all('disconnectAll');
      await sleep(500);
      // An independent participant keeps talking while everyone is offline.
      const anchor = io(ctx.url, { transports: ['websocket'], forceNew: true, reconnection: false });
      await new Promise((r) => anchor.once('connect', r));
      await anchor.emitWithAck('join', { clientId: 'load_anchor_client', name: 'Anchor' });
      const missedIds = [];
      for (let i = 0; i < 20; i++) {
        // Respect the per-socket message rate limit (burst 12, then 2/s), like a real user.
        for (;;) {
          const r = await anchor.emitWithAck('message:send', { clientMsgId: `anchor_${process.pid}_${i}`, content: `while offline ${i}` });
          if (r.ok) { missedIds.push(r.message.id); break; }
          if (!/too quickly/.test(r.error)) throw new Error(r.error);
          await sleep(600);
        }
      }
      await rpc(ctx.server, 'reset');
      const t0 = now();
      const res = await ctx.all('reconnectAll', { spreadMs: 2000 });
      const stormWallMs = Math.round(now() - t0);
      const storm = await ctx.metrics();
      const recovered = await ctx.verify(missedIds);
      const after = await ctx.measure(() => ctx.all('round', { spreadMs: 500 }));
      anchor.close();
      return {
        users: 100, join, missedWhileOffline: missedIds.length,
        reconnect: { ...stats(res.flatMap((r) => r.times)), failed: res.reduce((a, r) => a + r.failed, 0), stormWallMs },
        recovered: { expected: missedIds.length * 100, ...recovered },
        stormServer: storm, afterReconnect: after,
      };
    } finally { await ctx.close(); }
  },
  history: async () => {
    const ctx = await setup();
    try {
      const seed = await rpc(ctx.server, 'seed', { count: 10000 });
      const plan = await rpc(ctx.server, 'explain');
      await ctx.connect(100, 2000);
      await ctx.metrics({ reset: true });
      // 100 participants open the app at once and load the latest page.
      const t0 = now();
      const loads = await Promise.all(Array.from({ length: 100 }, async () => {
        const s = now();
        const r = await fetch(`${ctx.url}/api/messages?limit=50`);
        await r.json();
        return now() - s;
      }));
      const concurrentWall = now() - t0;
      // One client scrolls back through the whole history, 50 at a time.
      const pageTimes = [];
      const ids = [];
      let body = await (await fetch(`${ctx.url}/api/messages?limit=50`)).json();
      ids.unshift(...body.messages.map((m) => m.id));
      while (body.hasMore) {
        const s = now();
        body = await (await fetch(`${ctx.url}/api/messages?before=${ids[0]}&limit=50`)).json();
        pageTimes.push(now() - s);
        ids.unshift(...body.messages.map((m) => m.id));
      }
      const sorted = ids.every((v, i) => i === 0 || v > ids[i - 1]);
      const msg = await ctx.measure(() => ctx.all('round', { spreadMs: 1000 }));
      return {
        seeded: seed.count, seedMs: Math.round(seed.ms), plan,
        latestPage100Concurrent: { ...stats(loads), wallMs: Math.round(concurrentWall) },
        paginate: { pages: pageTimes.length + 1, total: ids.length, unique: new Set(ids).size, sorted, perPage: stats(pageTimes) },
        messagingWithLargeHistory: msg,
      };
    } finally { await ctx.close(); }
  },
  stability: async () => {
    const ctx = await setup();
    try {
      const join = await ctx.connect(100, 3000);
      const durationMs = QUICK ? 60000 : 300000;
      const samples = [];
      const sampler = (async () => {
        const end = Date.now() + durationMs;
        while (Date.now() < end) {
          const m = await ctx.metrics({ gc: true });
          samples.push({ t: Math.round((Date.now() - (end - durationMs)) / 1000), heapMB: m.heapMB, rssMB: m.rssMB, conns: m.connections });
          await sleep(QUICK ? 10000 : 30000);
        }
      })();
      const msg = await ctx.measure(() => ctx.all('sustain', { intervalMs: 20000, durationMs, typing: true }));
      await sampler;
      const final = await ctx.metrics({ gc: true });
      samples.push({ t: 'end', heapMB: final.heapMB, rssMB: final.rssMB, conns: final.connections });
      return { users: 100, durationS: durationMs / 1000, join, ...msg, memorySamples: samples };
    } finally { await ctx.close(); }
  },
};

function line(name, r) {
  if (r.error) return `${name}: ERROR ${r.error}`;
  const parts = [];
  if (r.users) parts.push(`users=${r.users}`);
  if (r.paginate) parts.push(`seeded=${r.seeded} latest-page x100 concurrent p95=${r.latestPage100Concurrent.p95}ms | full scroll-back ${r.paginate.pages} pages p95=${r.paginate.perPage.p95}ms unique=${r.paginate.unique} sorted=${r.paginate.sorted}`);
  if (r.upload) parts.push(`upload ${r.upload.files} files ${r.upload.totalMB}MB in ${r.upload.wallS}s (${r.upload.MBps} MB/s) errors=${r.upload.errors.length} | broadcast missing=${r.broadcast.missing} dup=${r.broadcast.dups} | download ${r.download.intact}/${r.download.files} intact ${r.download.MBps} MB/s | tmpLeft=${r.tmpLeft}`);
  if (r.reconnect) parts.push(`reconnect p50/p95=${r.reconnect.p50}/${r.reconnect.p95}ms failed=${r.reconnect.failed} | recovered missing=${r.recovered.missing} dup=${r.recovered.dups}`);
  if (r.messagingWithLargeHistory) r = { ...r, ...r.messagingWithLargeHistory };
  if (r.afterReconnect) parts.push(`after: ${line('', r.afterReconnect)}`);
  if (r.join) parts.push(`join p95=${r.join.connect.p95}ms fail=${r.join.failed}`);
  if (r.delivery) parts.push(`ack p50/p95/p99=${r.ack.p50}/${r.ack.p95}/${r.ack.p99}ms`, `delivery p50/p95/p99=${r.delivery.p50}/${r.delivery.p95}/${r.delivery.p99}ms`, `persisted=${r.persisted} delivered=${r.delivered}/${r.expectedDeliveries} missing=${r.missing} dup=${r.duplicates} sendFail=${r.sendFailures} drops=${r.unexpectedDisconnects}`);
  const s = r.server || r.stormServer;
  if (s) parts.push(`loop p95=${s.eventLoop.p95}ms max=${s.eventLoop.max}ms cpu=${s.cpuPct}% rss=${s.peakRssMB}MB errors=${s.serverErrors + s.uncaught + s.unhandled}`);
  if (s?.app?.processing) parts.push(`server-proc p95=${s.app.processing.p95}ms`);
  return `${name}: ${parts.join(' | ')}`;
}

async function main() {
  const names = argv.only ? String(argv.only).split(',') : Object.keys(SCENARIOS);
  const results = { label: argv.label || 'run', quick: QUICK, appDir: APP_DIR, node: process.version, cpu: os.cpus()[0].model, cores: os.cpus().length, workers: WORKERS, startedAt: new Date().toISOString(), scenarios: {} };
  console.log(`Load test (${QUICK ? 'quick' : 'full'}) against ${APP_DIR} — ${results.cpu}, ${results.cores} cores, ${WORKERS} client workers`);
  for (const name of names) {
    const t0 = Date.now();
    process.stdout.write(`▶ ${name}… `);
    try {
      results.scenarios[name] = await SCENARIOS[name]();
    } catch (e) {
      results.scenarios[name] = { error: e.message };
    }
    console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s\n  ${line(name, results.scenarios[name])}`);
  }
  const out = argv.out || path.join(__dirname, '..', 'bench-results', `${results.label}${QUICK ? '-quick' : ''}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(results, null, 2));
  console.log(`\nResults written to ${out}`);
  process.exit(0);
}

main();
