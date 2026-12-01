'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const http = require('node:http');
const { tempDataDir, startServer, joinClient, send, newMsgId, once, waitFor, getJson } = require('./helpers');

test('real-time messaging and persistence', async (t) => {
  const dataDir = tempDataDir();
  const opts = { dataDir, rate: { messages: { capacity: 30, perSec: 100 } } };
  let server = await startServer(opts);
  const sockets = [];
  t.after(async () => {
    sockets.forEach((s) => s.close());
    await server.close();
  });

  const alice = await joinClient(server.url, 'Alice');
  const bob = await joinClient(server.url, 'Bob');
  sockets.push(alice, bob);

  await t.test('two clients exchange messages', async () => {
    const got = once(bob, 'message:new');
    const ack = await send(alice, 'Hello Bob 👋');
    assert.equal(ack.ok, true);
    const msg = await got;
    assert.equal(msg.content, 'Hello Bob 👋');
    assert.equal(msg.senderName, 'Alice');
    assert.equal(msg.id, ack.message.id);

    const back = once(alice, 'message:new');
    await send(bob, 'Hi Alice');
    assert.equal((await back).senderName, 'Bob');
  });

  await t.test('message is stored in SQLite before the ack', async () => {
    const ack = await send(alice, 'persist me');
    assert.equal(ack.ok, true);
    // Independent connection to the same file, read immediately after ack.
    const db = new DatabaseSync(server.config.dbPath, { readOnly: true });
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(ack.message.id);
    db.close();
    assert.equal(row.content, 'persist me');
    assert.equal(row.sender_name, 'Alice');
    assert.equal(typeof row.created_at, 'number');
    assert.equal(row.client_msg_id, ack.message.clientMsgId);
  });

  await t.test('duplicate retries do not create duplicate records', async () => {
    const clientMsgId = newMsgId();
    const before = server.store.count();
    const a = await alice.timeout(3000).emitWithAck('message:send', { clientMsgId, content: 'once only' });
    const b = await alice.timeout(3000).emitWithAck('message:send', { clientMsgId, content: 'once only' });
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(b.duplicate, true);
    assert.equal(a.message.id, b.message.id);
    assert.equal(server.store.count(), before + 1);
    // Another sender cannot hijack the id
    const c = await bob.timeout(3000).emitWithAck('message:send', { clientMsgId, content: 'hijack' });
    assert.equal(c.ok, false);
  });

  await t.test('invalid and oversized messages are rejected', async () => {
    const cases = [
      { clientMsgId: newMsgId(), content: '' },
      { clientMsgId: newMsgId(), content: '   \n  ' },
      { clientMsgId: newMsgId(), content: 'x'.repeat(5001) },
      { clientMsgId: newMsgId(), content: 12345 },
      { clientMsgId: 'bad id!', content: 'hello' },
      { clientMsgId: newMsgId(), content: 'hi', replyTo: 999999 },
      'not-an-object',
    ];
    const before = server.store.count();
    for (const payload of cases) {
      const res = await alice.timeout(3000).emitWithAck('message:send', payload);
      assert.equal(res.ok, false, `should reject ${JSON.stringify(payload).slice(0, 60)}`);
      assert.ok(res.error);
    }
    assert.equal(server.store.count(), before);
    const ok = await send(alice, 'y'.repeat(5000));
    assert.equal(ok.ok, true, 'exactly 5000 chars is allowed');
  });

  await t.test('names are validated (max 40 chars)', async () => {
    const { connect } = require('./helpers');
    const s = connect(server.url);
    sockets.push(s);
    await once(s, 'connect');
    const long = await s.timeout(3000).emitWithAck('join', { clientId: 'client_long_name', name: 'n'.repeat(41) });
    assert.equal(long.ok, false);
    const empty = await s.timeout(3000).emitWithAck('join', { clientId: 'client_long_name', name: '   ' });
    assert.equal(empty.ok, false);
    const notJoined = await s.timeout(3000).emitWithAck('message:send', { clientMsgId: newMsgId(), content: 'x' });
    assert.equal(notJoined.ok, false);
  });

  await t.test('XSS payloads are stored and returned verbatim as plain text', async () => {
    const payload = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    const ack = await send(alice, payload);
    assert.equal(ack.message.content, payload);
    const { body, headers } = await getJson(`${server.url}/api/messages?after=${ack.message.id - 1}&limit=1`);
    assert.equal(body.messages[0].content, payload);
    assert.match(headers.get('content-type'), /application\/json/);
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.match(headers.get('content-security-policy'), /script-src 'self'/);
  });

  await t.test('replies reference the original message', async () => {
    const orig = await send(alice, 'original');
    const reply = await send(bob, 'a reply', { replyTo: orig.message.id });
    assert.equal(reply.ok, true);
    assert.equal(reply.message.replyTo.id, orig.message.id);
    assert.equal(reply.message.replyTo.content, 'original');
  });

  await t.test('disconnected users recover missed messages', async () => {
    const carol = await joinClient(server.url, 'Carol');
    const last = await send(alice, 'before carol leaves');
    carol.close();
    const missed = [];
    for (let i = 0; i < 5; i++) missed.push((await send(alice, `missed ${i}`)).message.id);
    const again = await joinClient(server.url, 'Carol', carol.clientId);
    sockets.push(again);
    const { body } = await getJson(`${server.url}/api/messages?after=${last.message.id}`);
    assert.deepEqual(body.messages.map((m) => m.id), missed);
    assert.equal(body.hasMore, false);
  });

  await t.test('presence, typing and join/leave events', async () => {
    const joined = waitFor(alice, 'user:joined', (u) => u.name === 'Dave');
    const dave = await joinClient(server.url, 'Dave');
    assert.equal((await joined).name, 'Dave');
    const typing = once(alice, 'typing');
    dave.emit('typing', { typing: true });
    const ev = await typing;
    assert.equal(ev.name, 'Dave');
    assert.equal(ev.typing, true);
    const left = waitFor(alice, 'user:left', (u) => u.name === 'Dave');
    dave.close();
    assert.equal((await left).name, 'Dave');
  });

  await t.test('message rate limiting', async () => {
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => send(bob, `spam ${i}`)));
    const rejected = results.filter((r) => !r.ok);
    assert.ok(rejected.length > 0, 'some messages should be rate limited');
    assert.match(rejected[0].error, /too quickly/);
  });

  await t.test('sender can delete own message and deletion broadcasts to everyone', async () => {
    const target = await send(alice, 'delete me');
    const reply = await send(alice, 'reply to deleted', { replyTo: target.message.id });
    assert.equal(reply.ok, true);

    // Another user cannot delete Alice's message.
    const denied = await bob.timeout(3000).emitWithAck('message:delete', { id: target.message.id });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /own messages/);

    // Alice deletes her message; Bob receives message:deleted.
    const deletedEv = once(bob, 'message:deleted');
    const ok = await alice.timeout(3000).emitWithAck('message:delete', { id: target.message.id });
    assert.equal(ok.ok, true);
    assert.equal(ok.id, target.message.id);
    assert.equal((await deletedEv).id, target.message.id);

    // Deleted message is gone; reply remains readable without broken FK references.
    assert.equal(server.store.getById(target.message.id), null);
    const replyAfter = server.store.getById(reply.message.id);
    assert.equal(replyAfter.content, 'reply to deleted');
    assert.equal(replyAfter.replyTo, null);

    // Deleting a non-existent id fails cleanly.
    const missing = await alice.timeout(3000).emitWithAck('message:delete', { id: target.message.id });
    assert.equal(missing.ok, false);
  });

  await t.test('messages survive a server restart', async () => {
    const ack = await send(alice, 'survive restart');
    const count = server.store.count();
    sockets.forEach((s) => s.close());
    sockets.length = 0;
    await server.close();
    server = await startServer(opts);
    assert.equal(server.store.count(), count);
    const { body } = await getJson(`${server.url}/api/messages?limit=5`);
    assert.ok(body.messages.some((m) => m.id === ack.message.id && m.content === 'survive restart'));
    // New ids continue after the old ones.
    const eve = await joinClient(server.url, 'Eve');
    sockets.push(eve);
    const next = await send(eve, 'after restart');
    assert.ok(next.message.id > ack.message.id);
  });
});

test('cursor pagination returns ordered, non-overlapping pages', async (t) => {
  const server = await startServer({ dataDir: tempDataDir(), rate: { messages: { capacity: 1000, perSec: 1000 } } });
  const s = await joinClient(server.url, 'Pager');
  t.after(async () => { s.close(); await server.close(); });
  for (let i = 1; i <= 120; i++) await send(s, `m${i}`);

  const latest = (await getJson(`${server.url}/api/messages`)).body;
  assert.equal(latest.messages.length, 50);
  assert.equal(latest.hasMore, true);
  assert.equal(latest.messages.at(-1).content, 'm120');
  const ids = latest.messages.map((m) => m.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));

  const p2 = (await getJson(`${server.url}/api/messages?before=${ids[0]}&limit=50`)).body;
  assert.equal(p2.messages.length, 50);
  assert.equal(p2.hasMore, true);
  assert.ok(p2.messages.at(-1).id < ids[0]);
  const p3 = (await getJson(`${server.url}/api/messages?before=${p2.messages[0].id}&limit=50`)).body;
  assert.equal(p3.messages.length, 20);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.messages[0].content, 'm1');
  const all = [...p3.messages, ...p2.messages, ...latest.messages].map((m) => m.content);
  assert.deepEqual(all, Array.from({ length: 120 }, (_, i) => `m${i + 1}`));

  const after = (await getJson(`${server.url}/api/messages?after=${ids[10]}`)).body;
  assert.equal(after.messages[0].id, ids[11]);
  for (const bad of ['before=abc', 'after=-1', 'before=1&after=2', 'before=1%20OR%201=1']) {
    assert.equal((await getJson(`${server.url}/api/messages?${bad}`)).status, 400, bad);
  }
});

test('requests from foreign origins and hosts are refused', async (t) => {
  const server = await startServer({ dataDir: tempDataDir() });
  t.after(() => server.close());
  const bad = await fetch(`${server.url}/api/messages`, { headers: { Origin: 'http://evil.example' } });
  assert.equal(bad.status, 403);
  const ok = await fetch(`${server.url}/api/messages`, { headers: { Origin: server.url } });
  assert.equal(ok.status, 200);
  // DNS-rebinding style request: valid socket, foreign Host header.
  const status = await new Promise((resolve, reject) => {
    const req = http.get(`${server.url}/api/messages`, { headers: { Host: 'evil.example:3000' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
  });
  assert.equal(status, 403);
  const { connect } = require('./helpers');
  const s = connect(server.url, { extraHeaders: { Origin: 'http://evil.example' } });
  const err = await once(s, 'connect_error');
  s.close();
  assert.ok(err);
});

test('frontend never renders user content with innerHTML', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, '..', 'public', 'js');
  for (const f of fs.readdirSync(dir)) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(src, /\.innerHTML\s*=|outerHTML\s*=|insertAdjacentHTML|document\.write|eval\(|new Function/, f);
  }
});
