'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io: ioClient } = require('socket.io-client');
const { createChatServer } = require('../src/app');

/** Isolated temp data dir per test file — never touches ./data. */
function tempDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chat-test-'));
}

async function startServer(overrides = {}) {
  const chat = createChatServer({ port: 0, host: '127.0.0.1', log: false, leaveGraceMs: 50, ...overrides });
  const { port } = await chat.listen();
  chat.url = `http://127.0.0.1:${port}`;
  return chat;
}

function connect(url, opts = {}) {
  return ioClient(url, { transports: ['websocket'], reconnection: false, forceNew: true, ...opts });
}

function once(socket, event, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeout);
    socket.once(event, (data) => {
      clearTimeout(t);
      resolve(data);
    });
  });
}

function waitFor(socket, event, predicate, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timeout waiting for ${event}`));
    }, timeout);
    function handler(data) {
      if (!predicate(data)) return;
      clearTimeout(t);
      socket.off(event, handler);
      resolve(data);
    }
    socket.on(event, handler);
  });
}

async function joinClient(url, name, clientId = `client_${Math.random().toString(36).slice(2, 12)}`, opts) {
  const socket = connect(url, opts);
  await once(socket, 'connect');
  const res = await socket.timeout(3000).emitWithAck('join', { clientId, name });
  if (!res.ok) throw new Error(res.error);
  socket.clientId = clientId;
  return socket;
}

let seq = 0;
const newMsgId = () => `msg_${process.pid}_${Date.now()}_${++seq}`;

function send(socket, content, extra = {}) {
  return socket.timeout(3000).emitWithAck('message:send', { clientMsgId: newMsgId(), content, ...extra });
}

async function getJson(url) {
  const res = await fetch(url);
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

async function upload(baseUrl, { name, bytes, type = 'application/octet-stream', clientMsgId = newMsgId(), senderId = 'uploader_123', senderName = 'Uploader', caption = '' }) {
  const form = new FormData();
  form.append('clientMsgId', clientMsgId);
  form.append('senderId', senderId);
  form.append('senderName', senderName);
  form.append('caption', caption);
  form.append('file', new Blob([bytes], { type }), name);
  const res = await fetch(`${baseUrl}/api/upload`, { method: 'POST', body: form });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// Minimal valid files
const PNG_1x1 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
  '1f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(200, 1)]);

module.exports = { tempDataDir, startServer, connect, once, waitFor, joinClient, send, newMsgId, getJson, upload, PNG_1x1, PDF, DOCX };
