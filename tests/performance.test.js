'use strict';
// Tests for the scalability / resource-protection behaviour added for 100+ users.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { tempDataDir, startServer, connect, once, joinClient, send, newMsgId, upload, waitFor, PDF } = require('./helpers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Start a multipart upload, send only part of the body and keep the request open. */
function partialUpload(baseUrl, { name = 'big.pdf', size = 512 * 1024 } = {}) {
  const u = new URL(baseUrl);
  const boundary = `----b${Date.now()}`;
  const field = (k, v) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  const head = Buffer.from(field('clientMsgId', newMsgId()) + field('senderId', 'partial_uploader') + field('senderName', 'Partial')
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/pdf\r\n\r\n`);
  const body = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(size - 9, 0x41)]);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const req = http.request({
    host: u.hostname, port: u.port, path: '/api/upload', method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': head.length + body.length + tail.length },
  });
  const response = new Promise((resolve, reject) => {
    req.on('response', (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
  });
  req.write(head);
  req.write(body.subarray(0, 1024));
  return {
    response,
    finish() { req.write(body.subarray(1024)); req.end(tail); return response; },
    abort() { req.destroy(); response.catch(() => {}); },
  };
}

test('presence broadcasts are coalesced during a mass join', async (t) => {
  const server = await startServer({ dataDir: tempDataDir(), presenceIntervalMs: 400 });
  const observer = await joinClient(server.url, 'Observer');
  const events = [];
  observer.on('presence', (p) => events.push(p.count));
  const others = await Promise.all(Array.from({ length: 20 }, (_, i) => joinClient(server.url, `Guest ${i}`)));
  t.after(async () => { [observer, ...others].forEach((s) => s.close()); await server.close(); });
  await sleep(1000);
  assert.ok(events.length >= 1 && events.length <= 5, `expected a few coalesced presence events, got ${events.length}`);
  assert.equal(events.at(-1), 21, 'final participant count is exact');
});

test('typing indicators are throttled and cleared on send', async (t) => {
  const server = await startServer({ dataDir: tempDataDir() });
  const a = await joinClient(server.url, 'Typist');
  const b = await joinClient(server.url, 'Reader');
  t.after(async () => { a.close(); b.close(); await server.close(); });
  const seen = [];
  b.on('typing', (e) => seen.push(e.typing));
  for (let i = 0; i < 10; i++) a.emit('typing', { typing: true });
  await sleep(300);
  assert.deepEqual(seen, [true], 'ten keystroke events relay as one');
  const stop = waitFor(b, 'typing', (e) => e.typing === false);
  await send(a, 'done typing');
  await stop;
});

test('static assets are gzip-compressed, revalidated and never stale', async (t) => {
  const server = await startServer({ dataDir: tempDataDir() });
  t.after(() => server.close());
  const res = await fetch(`${server.url}/js/chat.js`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  const etag = res.headers.get('etag');
  assert.ok(etag);
  const text = await res.text(); // fetch decodes gzip transparently
  assert.equal(text, fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8'));
  const again = await fetch(`${server.url}/js/chat.js`, { headers: { 'If-None-Match': etag } });
  assert.equal(again.status, 304);
  const vendor = await fetch(`${server.url}/vendor/socket.io.min.js`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(vendor.status, 200);
  assert.equal(vendor.headers.get('content-encoding'), 'gzip');
  // Raw compressed size check via http (fetch hides it)
  const raw = await new Promise((resolve) => http.get(`${server.url}/vendor/socket.io.min.js`, { headers: { 'Accept-Encoding': 'gzip' } }, (r) => {
    const chunks = [];
    r.on('data', (c) => chunks.push(c));
    r.on('end', () => resolve(Buffer.concat(chunks)));
  }));
  assert.ok(raw.length < zlib.gunzipSync(raw).length / 2, 'compressed to under half');
  const html = await fetch(`${server.url}/`);
  assert.match(await html.text(), /\/vendor\/socket\.io\.min\.js/);
  const api = await fetch(`${server.url}/api/messages`);
  assert.equal(api.headers.get('cache-control'), 'no-store');
  for (const p of ['/..%2fsrc%2fapp.js', '/js/..%2f..%2fserver.js', '/%2e%2e/package.json']) {
    const r = await fetch(`${server.url}${p}`);
    assert.ok([400, 403, 404].includes(r.status), `${p} -> ${r.status}`);
  }
  // Security headers still applied to static responses.
  assert.match(html.headers.get('content-security-policy'), /script-src 'self'/);
});

test('uploads are admitted with bounded concurrency and a bounded queue', async (t) => {
  const server = await startServer({ dataDir: tempDataDir(), uploadConcurrency: 1, uploadQueueMax: 1, uploadQueueWaitMs: 400, uploadConcurrencyPerIp: 10, rate: { uploads: { capacity: 100, perSec: 100 } } });
  t.after(() => server.close());
  const first = partialUpload(server.url);
  await sleep(150); // first upload now holds the only slot
  const queued = upload(server.url, { name: 'queued.pdf', bytes: PDF }); // waits in queue
  await sleep(50);
  const rejected = await upload(server.url, { name: 'rejected.pdf', bytes: PDF }); // queue full
  assert.equal(rejected.status, 503);
  assert.match(rejected.body.error, /busy/i);
  const timedOut = await queued; // waited 400 ms, still no slot
  assert.equal(timedOut.status, 503);
  const done = await first.finish();
  assert.equal(done.status, 201);
  const after = await upload(server.url, { name: 'after.pdf', bytes: PDF });
  assert.equal(after.status, 201, 'slot released after completion');
  assert.equal(server.metrics.snapshot().counters.uploadsRejectedBusy, 2);
});

test('queued uploads proceed when a slot frees up; per-device limit applies', async (t) => {
  const server = await startServer({ dataDir: tempDataDir(), uploadConcurrency: 1, uploadQueueMax: 5, uploadQueueWaitMs: 5000, uploadConcurrencyPerIp: 2, rate: { uploads: { capacity: 100, perSec: 100 } } });
  t.after(() => server.close());
  const first = partialUpload(server.url);
  await sleep(150);
  const queued = upload(server.url, { name: 'queued.pdf', bytes: PDF });
  await sleep(100);
  const perIp = await upload(server.url, { name: 'third.pdf', bytes: PDF });
  assert.equal(perIp.status, 429, 'third concurrent upload from one device is refused');
  assert.equal((await first.finish()).status, 201);
  assert.equal((await queued).status, 201, 'queued upload completes once the slot frees');
});

test('aborted uploads leave no temp files and no message', async (t) => {
  const server = await startServer({ dataDir: tempDataDir() });
  t.after(() => server.close());
  const before = server.store.count();
  const p = partialUpload(server.url, { size: 2 * 1024 * 1024 });
  await sleep(200);
  p.abort();
  await sleep(300);
  assert.deepEqual(fs.readdirSync(server.config.tmpDir), []);
  assert.equal(server.store.count(), before);
  const ok = await upload(server.url, { name: 'next.pdf', bytes: PDF });
  assert.equal(ok.status, 201, 'admission slot was released');
});

test('startup sweeps interrupted uploads but never touches attached files', async (t) => {
  const dataDir = tempDataDir();
  const s1 = await startServer({ dataDir });
  const res = await upload(s1.url, { name: 'keep.pdf', bytes: PDF });
  assert.equal(res.status, 201);
  await s1.close();
  const tmp = path.join(dataDir, 'uploads', '.tmp');
  fs.writeFileSync(path.join(tmp, 'deadbeefdeadbeefdeadbeefdeadbeef'), 'partial');
  const s2 = await startServer({ dataDir });
  t.after(() => s2.close());
  assert.deepEqual(fs.readdirSync(tmp), []);
  const dl = await fetch(`${s2.url}${res.body.message.attachment.url}`);
  assert.equal(dl.status, 200);
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), PDF);
});

test('uploads are refused when free disk space is too low', async (t) => {
  const server = await startServer({ dataDir: tempDataDir(), minFreeDiskBytes: Number.MAX_SAFE_INTEGER });
  t.after(() => server.close());
  const res = await upload(server.url, { name: 'a.pdf', bytes: PDF });
  assert.equal(res.status, 507);
  assert.match(res.body.error, /disk/i);
});

test('global connection cap refuses sockets beyond the limit', async (t) => {
  const server = await startServer({ dataDir: tempDataDir(), maxConnections: 2 });
  const a = await joinClient(server.url, 'One');
  const b = await joinClient(server.url, 'Two');
  const c = connect(server.url);
  t.after(async () => { [a, b, c].forEach((s) => s.close()); await server.close(); });
  const err = await once(c, 'connect_error');
  assert.ok(err);
});

test('fast insert path returns exactly what is stored', async (t) => {
  const server = await startServer({ dataDir: tempDataDir() });
  const a = await joinClient(server.url, 'Shape');
  t.after(async () => { a.close(); await server.close(); });
  const ack = await send(a, 'shape check ✓ <b>x</b>');
  assert.deepEqual(ack.message, server.store.getById(ack.message.id));
  const reply = await send(a, 'reply', { replyTo: ack.message.id });
  assert.deepEqual(reply.message, server.store.getById(reply.message.id));
  assert.equal(server.store.totalAttachmentBytes(), 0);
});

test('concurrent submissions and retries: no loss, no duplicates, ordered', async (t) => {
  const server = await startServer({ dataDir: tempDataDir() });
  const observer = await joinClient(server.url, 'Observer');
  const senders = await Promise.all(Array.from({ length: 50 }, (_, i) => joinClient(server.url, `S${i}`)));
  t.after(async () => { [observer, ...senders].forEach((s) => s.close()); await server.close(); });
  const got = [];
  observer.on('message:new', (m) => got.push(m.id));
  observer.on('message:batch', (list) => list.forEach((m) => got.push(m.id)));
  // Every sender submits once and immediately "retries" the same id.
  const acks = await Promise.all(senders.flatMap((s, i) => {
    const payload = { clientMsgId: `concurrent_${i}_${Date.now()}`, content: `m${i}` };
    return [s.timeout(5000).emitWithAck('message:send', payload), s.timeout(5000).emitWithAck('message:send', payload)];
  }));
  assert.ok(acks.every((r) => r.ok));
  const ids = new Set(acks.map((r) => r.message.id));
  assert.equal(ids.size, 50);
  assert.equal(server.store.count(), 50);
  await sleep(200);
  assert.equal(got.length, 50, 'each message broadcast once');
  assert.deepEqual(got, [...got].sort((x, y) => x - y), 'broadcast order follows server ids');
});
