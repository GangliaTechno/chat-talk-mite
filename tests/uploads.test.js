'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { tempDataDir, startServer, joinClient, waitFor, upload, newMsgId, PNG_1x1, PDF, DOCX } = require('./helpers');

function rawGet(base, rawPath) {
  // Send the path exactly as written (no URL normalisation of "../").
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = http.request({ host: u.hostname, port: u.port, path: rawPath, method: 'GET' }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}

test('file uploads and downloads', async (t) => {
  const dataDir = tempDataDir();
  const opts = { dataDir, maxFileBytes: 1024 * 1024, rate: { uploads: { capacity: 100, perSec: 100 } } };
  let server = await startServer(opts);
  const watcher = await joinClient(server.url, 'Watcher');
  t.after(async () => {
    watcher.close();
    await server.close();
  });
  const stored = {};

  await t.test('image upload is persisted, broadcast and downloadable', async () => {
    const broadcast = waitFor(watcher, 'message:new', (m) => m.type === 'file');
    const res = await upload(server.url, { name: 'photo.png', bytes: PNG_1x1, type: 'text/html', caption: 'look' });
    assert.equal(res.status, 201);
    const m = res.body.message;
    assert.equal(m.attachment.kind, 'image');
    assert.equal(m.attachment.mime, 'image/png', 'client MIME type is ignored');
    assert.equal(m.attachment.width, 1);
    assert.equal(m.content, 'look');
    assert.match(m.attachment.id, /^[a-f0-9]{32}$/);
    assert.equal((await broadcast).id, m.id);
    // stored under a random server-generated name, outside public/
    assert.ok(fs.existsSync(path.join(server.config.uploadDir, m.attachment.id)));
    assert.ok(!fs.existsSync(path.join(server.config.uploadDir, 'photo.png')));

    const dl = await fetch(`${server.url}${m.attachment.url}`);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-type'), 'image/png');
    assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
    assert.match(dl.headers.get('content-disposition'), /^inline; filename="photo.png"/);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), PNG_1x1);
    const forced = await fetch(`${server.url}${m.attachment.url}?download=1`);
    assert.match(forced.headers.get('content-disposition'), /^attachment;/);
    stored.image = m;
  });

  await t.test('documents upload and download as attachments', async () => {
    for (const [name, bytes, mime] of [['report.pdf', PDF, 'application/pdf'], ['notes.docx', DOCX, /wordprocessingml/], ['readme.txt', Buffer.from('plain text ✓\n'), /text\/plain/]]) {
      const res = await upload(server.url, { name, bytes });
      assert.equal(res.status, 201, `${name}: ${JSON.stringify(res.body)}`);
      const dl = await fetch(`${server.url}${res.body.message.attachment.url}`);
      assert.equal(dl.status, 200);
      if (mime instanceof RegExp) assert.match(dl.headers.get('content-type'), mime);
      else assert.equal(dl.headers.get('content-type'), mime);
      assert.match(dl.headers.get('content-disposition'), /^attachment;/);
      assert.deepEqual(Buffer.from(await dl.arrayBuffer()), bytes);
      stored[name] = res.body.message;
    }
  });

  await t.test('duplicate upload retries return the same message', async () => {
    const clientMsgId = newMsgId();
    const a = await upload(server.url, { name: 'dup.pdf', bytes: PDF, clientMsgId });
    const b = await upload(server.url, { name: 'dup.pdf', bytes: PDF, clientMsgId });
    assert.equal(a.status, 201);
    assert.equal(b.status, 200);
    assert.equal(b.body.duplicate, true);
    assert.equal(a.body.message.id, b.body.message.id);
    const files = fs.readdirSync(server.config.uploadDir).filter((f) => !f.startsWith('.'));
    assert.equal(new Set(files).size, files.length);
    assert.equal(fs.readdirSync(server.config.tmpDir).length, 0, 'no temp files left behind');
  });

  await t.test('oversized files are rejected', async () => {
    const res = await upload(server.url, { name: 'big.zip', bytes: Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(1024 * 1024 + 10)]) });
    assert.equal(res.status, 413);
    assert.match(res.body.error, /too large/i);
    assert.equal(fs.readdirSync(server.config.tmpDir).length, 0);
  });

  await t.test('prohibited and spoofed files are rejected', async () => {
    const cases = [
      ['evil.exe', Buffer.from('MZ\x90\x00 this is a PE file')],
      ['page.html', Buffer.from('<html><script>alert(1)</script></html>')],
      ['vector.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
      ['app.js', Buffer.from('alert(1)')],
      ['run.sh', Buffer.from('#!/bin/sh\nrm -rf /\n')],
      ['fake.png', Buffer.from('<html><body>not an image</body></html>')],
      ['fake.pdf', Buffer.from('MZ not a pdf')],
      ['notes.txt', Buffer.from('<!DOCTYPE html><script>alert(1)</script>')],
      ['noext', Buffer.from('\x7fELF\x02\x01\x01 binary')],
      ['image.png.exe', PNG_1x1],
    ];
    for (const [name, bytes] of cases) {
      const res = await upload(server.url, { name, bytes });
      assert.ok([400, 415].includes(res.status), `${name} should be rejected, got ${res.status}`);
      assert.ok(res.body.error);
    }
    assert.equal(fs.readdirSync(server.config.tmpDir).length, 0);
  });

  await t.test('client-supplied filenames cannot traverse paths', async () => {
    const res = await upload(server.url, { name: '../../../etc/passwd.txt', bytes: Buffer.from('hello') });
    assert.equal(res.status, 201);
    assert.equal(res.body.message.attachment.name, 'passwd.txt');
    assert.ok(!fs.existsSync(path.join(dataDir, '..', 'etc')));
  });

  await t.test('path traversal on the download endpoint fails', async () => {
    for (const p of [
      '/api/files/../chat.db',
      '/api/files/..%2Fchat.db',
      '/api/files/..%2F..%2Fpackage.json',
      '/api/files/%2e%2e%2f%2e%2e%2fserver.js',
      '/api/files/.tmp',
      '/api/files/' + 'a'.repeat(32) + '%00',
      '/api/files/' + 'b'.repeat(32),
      '/chat.db',
      '/data/chat.db',
      '/uploads/' + stored.image.attachment.id,
      '/../src/app.js',
    ]) {
      const status = await rawGet(server.url, p);
      assert.ok([400, 403, 404].includes(status), `${p} returned ${status}`);
    }
  });

  await t.test('malformed upload requests fail cleanly', async () => {
    const noFile = new FormData();
    noFile.append('clientMsgId', newMsgId());
    assert.equal((await fetch(`${server.url}/api/upload`, { method: 'POST', body: noFile })).status, 400);
    const badName = await upload(server.url, { name: 'a.pdf', bytes: PDF, senderName: 'x'.repeat(41) });
    assert.equal(badName.status, 400);
    const foreign = await fetch(`${server.url}/api/upload`, { method: 'POST', headers: { Origin: 'http://evil.example' }, body: noFile });
    assert.equal(foreign.status, 403);
  });

  await t.test('attachments remain available after restart', async () => {
    watcher.close();
    await server.close();
    server = await startServer(opts);
    for (const m of [stored.image, stored['report.pdf']]) {
      const dl = await fetch(`${server.url}${m.attachment.url}`);
      assert.equal(dl.status, 200);
      assert.equal(Number(dl.headers.get('content-length')), m.attachment.size);
    }
    const { messages } = await (await fetch(`${server.url}/api/messages`)).json();
    assert.ok(messages.some((m) => m.id === stored.image.id && m.attachment.kind === 'image'));
  });
});

test('storage quota is enforced', async (t) => {
  const server = await startServer({ dataDir: tempDataDir(), storageQuotaBytes: 2000 });
  t.after(() => server.close());
  const first = await upload(server.url, { name: 'a.pdf', bytes: PDF });
  assert.equal(first.status, 201);
  const big = await upload(server.url, { name: 'b.txt', bytes: Buffer.alloc(2500, 'a') });
  assert.equal(big.status, 507); // rejected after receipt (exact size check)
  const huge = await upload(server.url, { name: 'c.txt', bytes: Buffer.alloc(20000, 'a') });
  assert.equal(huge.status, 507); // rejected up-front from Content-Length
  assert.equal(require('node:fs').readdirSync(server.config.tmpDir).length, 0);
});

test('deleting a file message removes its attachment from disk and frees quota', async (t) => {
  const server = await startServer({ dataDir: tempDataDir() });
  const sender = await joinClient(server.url, 'Uploader', 'uploader_1');
  t.after(async () => { sender.close(); await server.close(); });

  const { status, body } = await upload(server.url, {
    senderId: 'uploader_1',
    senderName: 'Uploader',
    name: 'note.txt',
    bytes: Buffer.from('hello attachment'),
  });
  assert.equal(status, 201);
  const fileId = body.message.attachment.id;
  const diskPath = require('node:path').join(server.config.uploadDir, fileId);
  assert.equal(require('node:fs').existsSync(diskPath), true);

  const ack = await sender.timeout(3000).emitWithAck('message:delete', { id: body.message.id });
  assert.equal(ack.ok, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(require('node:fs').existsSync(diskPath), false);
  assert.equal(server.store.totalAttachmentBytes(), 0);
  const dl = await fetch(`${server.url}${body.message.attachment.url}`);
  assert.equal(dl.status, 404);
});
