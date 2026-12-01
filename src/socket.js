'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const { RateLimiter } = require('./ratelimit');
const {
  ValidationError, validateId, validateName, validateContent, validateReplyTo, isPlainObject,
} = require('./validation');

const ROOM = 'chat';

/**
 * Socket.IO event handlers: join, messaging with persistence-before-ack,
 * presence, typing indicators and renames.
 */
function registerSocketHandlers(io, { store, config, log }) {
  const msgLimiter = new RateLimiter(config.rate.messages);
  const eventLimiter = new RateLimiter(config.rate.events);
  const presence = new Map(); // clientId -> { name, sockets: Set<socketId> }
  const leaveTimers = new Map(); // clientId -> timeout (grace period for refreshes)

  const presenceList = () => {
    const users = [...presence.entries()]
      .filter(([, p]) => p.sockets.size > 0)
      .map(([clientId, p]) => ({ clientId, name: p.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { users, count: users.length };
  };
  const emitPresence = () => io.to(ROOM).emit('presence', presenceList());

  const safeAck = (ack) => (typeof ack === 'function' ? ack : () => {});
  const fail = (ack, err) => {
    const message = err instanceof ValidationError ? err.message : 'Server error';
    if (!(err instanceof ValidationError)) log(`socket error: ${err && err.message}`);
    ack({ ok: false, error: message });
  };

  io.on('connection', (socket) => {
    socket.data.clientId = null;
    const joinTimer = setTimeout(() => {
      if (!socket.data.clientId) socket.disconnect(true);
    }, 20000);

    const allowed = () => eventLimiter.take(socket.id);

    socket.on('join', (payload, ack) => {
      ack = safeAck(ack);
      try {
        if (!allowed()) throw new ValidationError('Too many requests');
        if (!isPlainObject(payload)) throw new ValidationError('Invalid payload');
        if (socket.data.clientId) throw new ValidationError('Already joined');
        const clientId = validateId(payload.clientId, 'client id');
        const name = validateName(payload.name);
        socket.data.clientId = clientId;
        socket.data.name = name;
        clearTimeout(joinTimer);
        socket.join(ROOM);

        let entry = presence.get(clientId);
        const returning = leaveTimers.has(clientId);
        if (returning) {
          clearTimeout(leaveTimers.get(clientId));
          leaveTimers.delete(clientId);
        }
        const isNew = !entry || entry.sockets.size === 0;
        if (!entry) {
          entry = { name, sockets: new Set() };
          presence.set(clientId, entry);
        }
        entry.name = name;
        entry.sockets.add(socket.id);
        if (isNew && !returning) socket.to(ROOM).emit('user:joined', { clientId, name, at: Date.now() });
        emitPresence();
        ack({ ok: true, serverTime: Date.now(), ...presenceList() });
      } catch (err) {
        fail(ack, err);
      }
    });

    socket.on('message:send', (payload, ack) => {
      ack = safeAck(ack);
      try {
        if (!socket.data.clientId) throw new ValidationError('Join the chat first');
        if (!msgLimiter.take(socket.id)) throw new ValidationError('You are sending messages too quickly');
        if (!isPlainObject(payload)) throw new ValidationError('Invalid payload');
        const clientMsgId = validateId(payload.clientMsgId, 'message id');
        const content = validateContent(payload.content);
        const replyTo = validateReplyTo(payload.replyTo);
        // Persist first; only then acknowledge and broadcast.
        const { message, duplicate } = store.insertText({
          clientMsgId,
          senderId: socket.data.clientId,
          senderName: socket.data.name,
          content,
          replyTo,
        });
        ack({ ok: true, message, duplicate });
        if (!duplicate) io.to(ROOM).emit('message:new', message);
      } catch (err) {
        fail(ack, err);
      }
    });

    socket.on('message:delete', (payload, ack) => {
      ack = safeAck(ack);
      try {
        if (!socket.data.clientId) throw new ValidationError('Join the chat first');
        if (!allowed()) throw new ValidationError('Too many requests');
        if (!isPlainObject(payload)) throw new ValidationError('Invalid payload');
        const id = validateReplyTo(payload.id);
        if (!id) throw new ValidationError('Invalid message id');
        const { deletedFileId } = store.deleteById(id, socket.data.clientId);
        if (deletedFileId && config.uploadDir) {
          fsp.rm(path.join(config.uploadDir, deletedFileId), { force: true }).catch(() => {});
        }
        ack({ ok: true, id });
        io.to(ROOM).emit('message:deleted', { id });
      } catch (err) {
        fail(ack, err);
      }
    });

    socket.on('typing', (payload) => {
      if (!socket.data.clientId || !allowed()) return;
      const typing = Boolean(isPlainObject(payload) && payload.typing);
      socket.to(ROOM).emit('typing', { clientId: socket.data.clientId, name: socket.data.name, typing });
    });

    socket.on('user:rename', (payload, ack) => {
      ack = safeAck(ack);
      try {
        if (!socket.data.clientId) throw new ValidationError('Join the chat first');
        if (!allowed()) throw new ValidationError('Too many requests');
        if (!isPlainObject(payload)) throw new ValidationError('Invalid payload');
        const name = validateName(payload.name);
        const clientId = socket.data.clientId;
        const oldName = socket.data.name;
        const entry = presence.get(clientId);
        if (entry) entry.name = name;
        for (const id of entry ? entry.sockets : []) {
          const s = io.sockets.sockets.get(id);
          if (s) s.data.name = name;
        }
        if (oldName !== name) io.to(ROOM).emit('user:renamed', { clientId, oldName, name, at: Date.now() });
        emitPresence();
        ack({ ok: true, name });
      } catch (err) {
        fail(ack, err);
      }
    });

    socket.on('disconnect', () => {
      clearTimeout(joinTimer);
      msgLimiter.delete(socket.id);
      eventLimiter.delete(socket.id);
      const { clientId, name } = socket.data;
      if (!clientId) return;
      const entry = presence.get(clientId);
      if (!entry) return;
      entry.sockets.delete(socket.id);
      socket.to(ROOM).emit('typing', { clientId, name, typing: false });
      if (entry.sockets.size > 0) return;
      // Short grace period so a page refresh does not spam leave/join notices.
      const timer = setTimeout(() => {
        leaveTimers.delete(clientId);
        const current = presence.get(clientId);
        if (current && current.sockets.size === 0) {
          presence.delete(clientId);
          io.to(ROOM).emit('user:left', { clientId, name: current.name, at: Date.now() });
          emitPresence();
        }
      }, config.leaveGraceMs);
      leaveTimers.set(clientId, timer);
    });
  });

  return {
    broadcastMessage: (message) => io.to(ROOM).emit('message:new', message),
    presenceList,
    close: () => {
      for (const t of leaveTimers.values()) clearTimeout(t);
      leaveTimers.clear();
    },
  };
}

module.exports = { registerSocketHandlers, ROOM };
