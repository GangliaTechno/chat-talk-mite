'use strict';
// Verifies the app is exclusively ONE global group chat: no rooms, no recipients,
// no private/direct messages, identical shared history for everyone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDataDir, startServer, joinClient, waitFor, send, newMsgId, upload, getJson, PNG_1x1, PDF, DOCX } = require('./helpers');

const NAMES = ['Ana', 'Ben', 'Cleo', 'Dev', 'Eli'];

/** Collect every message:new event a socket receives. */
function record(socket) {
  const got = [];
  socket.on('message:new', (m) => got.push(m));
  return got;
}

async function until(fn, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition not met in time');
}

async function fetchAllHistory(baseUrl, pageSize) {
  const all = [];
  let { body } = await getJson(`${baseUrl}/api/messages?limit=${pageSize}`);
  all.unshift(...body.messages);
  let pages = 1;
  while (body.hasMore) {
    ({ body } = await getJson(`${baseUrl}/api/messages?before=${all[0].id}&limit=${pageSize}`));
    all.unshift(...body.messages);
    pages++;
  }
  return { all, pages };
}

test('single global group chat', async (t) => {
  const dataDir = tempDataDir();
  const server = await startServer({ dataDir, rate: { uploads: { capacity: 100, perSec: 100 } } });
  const clients = [];
  t.after(async () => {
    clients.forEach((c) => c.close());
    await server.close();
  });

  for (const name of NAMES) clients.push(await joinClient(server.url, name));
  const inbox = clients.map(record);
  const expectedIds = [];

  await t.test('all five users automatically join the same shared chat', async () => {
    // A (no-op) rename makes the server re-broadcast the participant list to the room.
    const presence = waitFor(clients[4], 'presence', (p) => p.count === 5);
    await clients[0].timeout(3000).emitWithAck('user:rename', { name: 'Ana' });
    const p = await presence;
    assert.deepEqual(p.users.map((u) => u.name), NAMES);
    // Exactly one Socket.IO room besides each socket's private id-room, and everyone is in it.
    const rooms = [...server.io.sockets.adapter.rooms.keys()].filter((r) => !server.io.sockets.sockets.has(r));
    assert.deepEqual(rooms, ['chat']);
    const members = server.io.sockets.adapter.rooms.get('chat');
    for (const c of clients) assert.ok(members.has(c.id), `${c.clientId} is in the shared room`);
  });

  await t.test('text messages from each client reach all five clients', async () => {
    for (let i = 0; i < clients.length; i++) {
      const ack = await send(clients[i], `hello from ${NAMES[i]}`);
      assert.equal(ack.ok, true);
      expectedIds.push(ack.message.id);
    }
    await until(() => inbox.every((box) => box.length >= 5));
    for (let i = 0; i < clients.length; i++) {
      assert.deepEqual(inbox[i].map((m) => m.id), expectedIds, `${NAMES[i]} received every message in order`);
      assert.deepEqual(inbox[i].map((m) => m.senderName), NAMES);
    }
  });

  await t.test('images and files from different clients reach all five clients', async () => {
    const files = [
      { from: 1, name: 'diagram.png', bytes: PNG_1x1, kind: 'image' },
      { from: 3, name: 'agenda.pdf', bytes: PDF, kind: 'document' },
      { from: 4, name: 'notes.docx', bytes: DOCX, kind: 'document' },
    ];
    for (const f of files) {
      const res = await upload(server.url, {
        name: f.name, bytes: f.bytes, senderId: clients[f.from].clientId, senderName: NAMES[f.from], caption: `${f.name} for everyone`,
      });
      assert.equal(res.status, 201);
      assert.equal(res.body.message.attachment.kind, f.kind);
      expectedIds.push(res.body.message.id);
    }
    await until(() => inbox.every((box) => box.length >= expectedIds.length));
    for (let i = 0; i < clients.length; i++) {
      assert.deepEqual(inbox[i].map((m) => m.id), expectedIds, `${NAMES[i]} received all attachments`);
      for (const m of inbox[i].slice(5)) {
        const dl = await fetch(`${server.url}${m.attachment.url}`);
        assert.equal(dl.status, 200, `${NAMES[i]} can download ${m.attachment.name}`);
        await dl.arrayBuffer();
      }
    }
  });

  await t.test('recipient / room fields cannot make a message private', async () => {
    const before = inbox.map((b) => b.length);
    const res = await clients[0].timeout(3000).emitWithAck('message:send', {
      clientMsgId: newMsgId(),
      content: 'attempted private message',
      to: clients[1].clientId,
      recipientId: clients[1].clientId,
      room: 'secret',
      private: true,
    });
    assert.equal(res.ok, true);
    expectedIds.push(res.message.id);
    await until(() => inbox.every((box, i) => box.length === before[i] + 1));
    for (const box of inbox) assert.equal(box.at(-1).content, 'attempted private message');
    // Stored/broadcast message carries no recipient or room information.
    assert.deepEqual(Object.keys(res.message).sort(),
      ['attachment', 'clientMsgId', 'content', 'createdAt', 'id', 'replyTo', 'senderId', 'senderName', 'type']);
    const cols = server.db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    assert.ok(!cols.some((c) => /recipient|room|^to_|target|conversation|channel/i.test(c)), `columns: ${cols}`);
  });

  await t.test('a join payload naming another room still lands in the global chat', async () => {
    const sneaky = await joinClient(server.url, 'Sneaky');
    clients.push(sneaky);
    inbox.push(record(sneaky));
    const otherJoin = await sneaky.timeout(3000).emitWithAck('join', { clientId: sneaky.clientId, name: 'Sneaky', room: 'private-room' });
    assert.equal(otherJoin.ok, false, 'cannot re-join into a different room');
    assert.deepEqual([...server.io.sockets.adapter.rooms.keys()].filter((r) => !server.io.sockets.sockets.has(r)), ['chat']);
    const before = inbox.map((b) => b.length);
    const ack = await send(clients[2], 'everyone including Sneaky');
    expectedIds.push(ack.message.id);
    await until(() => inbox.every((box, i) => box.length === before[i] + 1));
  });

  await t.test('there are no private-message events or endpoints', async () => {
    const count = server.store.count();
    const before = inbox.map((b) => b.length);
    for (const ev of ['private:message', 'dm', 'direct', 'message:private', 'room:join', 'join:room', 'conversation:create']) {
      clients[0].emit(ev, { to: clients[1].clientId, content: 'secret', room: 'x' }, () => {});
    }
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(server.store.count(), count, 'unknown events create nothing');
    assert.deepEqual(inbox.map((b) => b.length), before, 'unknown events deliver nothing');

    const routes = [
      ['GET', '/api/dm'], ['POST', '/api/dm'], ['GET', '/api/conversations'], ['POST', '/api/conversations'],
      ['GET', '/api/rooms'], ['POST', '/api/rooms'], ['GET', `/api/users/${clients[0].clientId}/messages`],
      ['POST', '/api/messages'], ['GET', '/api/messages/private'], ['GET', '/api/users'],
    ];
    for (const [method, p] of routes) {
      const res = await fetch(`${server.url}${p}`, { method });
      assert.equal(res.status, 404, `${method} ${p} must not exist`);
    }
    // Query parameters cannot narrow history to a user or recipient.
    const base = (await getJson(`${server.url}/api/messages?limit=50`)).body;
    for (const q of [`user=${clients[0].clientId}`, `to=${clients[1].clientId}`, 'room=secret', `senderId=${clients[0].clientId}`]) {
      const filtered = (await getJson(`${server.url}/api/messages?limit=50&${q}`)).body;
      assert.deepEqual(filtered, base, `?${q} must not filter history`);
    }
  });

  await t.test('a sixth client sees the entire history and attachments via pagination', async () => {
    const sixth = await joinClient(server.url, 'Fay');
    clients.push(sixth);
    const total = server.store.count();
    assert.equal(total, expectedIds.length);

    // Small page size to force several cursor-paginated requests.
    const { all, pages } = await fetchAllHistory(server.url, 3);
    assert.ok(pages >= 4, `paginated over ${pages} pages`);
    assert.deepEqual(all.map((m) => m.id), expectedIds, 'complete, ordered, no gaps or duplicates');
    assert.equal(new Set(all.map((m) => m.senderName)).size, 5);
    const attachments = all.filter((m) => m.attachment);
    assert.equal(attachments.length, 3);
    for (const m of attachments) {
      const dl = await fetch(`${server.url}${m.attachment.url}`);
      assert.equal(dl.status, 200);
      assert.equal(Number(dl.headers.get('content-length')), m.attachment.size);
      await dl.arrayBuffer();
    }
    // Default page (what the UI loads on join) is the same for every participant.
    const page = (await getJson(`${server.url}/api/messages`)).body;
    assert.deepEqual(page.messages.map((m) => m.id), expectedIds);

    // And the sixth client receives new real-time messages along with everyone else.
    const got = waitFor(sixth, 'message:new', (m) => m.content === 'welcome Fay');
    await send(clients[0], 'welcome Fay');
    assert.equal((await got).senderName, 'Ana');
  });
});

test('participant list items are not interactive (no private chat entry point)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const start = src.indexOf('function renderPresence');
  const end = src.indexOf('\n  }\n', start);
  const body = src.slice(start, end);
  assert.ok(start > 0 && body.includes("h('li'"));
  assert.doesNotMatch(body, /on:\s*\{|addEventListener|click|href|<a|'a'|'button'/);
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /<ul id="user-list" class="user-list"><\/ul>/);
  for (const f of ['app.js', 'chat.js', 'uploads.js']) {
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
    assert.doesNotMatch(js, /user-list[^\n]*addEventListener|private[\s_-]*(message|chat|conversation|room)|recipient|direct[\s_-]*message|\bdm\b/i, f);
  }
});
