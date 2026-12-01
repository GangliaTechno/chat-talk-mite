'use strict';
const express = require('express');
const { transaction } = require('./database');
const { ValidationError, validateCursor } = require('./validation');

const SELECT = `
SELECT m.id, m.client_msg_id, m.sender_id, m.sender_name, m.type, m.content, m.created_at, m.reply_to,
       r.sender_name AS r_sender_name, r.type AS r_type, substr(r.content, 1, 160) AS r_content,
       ra.original_name AS r_file_name,
       a.file_id, a.original_name, a.mime_type, a.kind, a.size, a.width, a.height
FROM messages m
LEFT JOIN messages r     ON r.id = m.reply_to
LEFT JOIN attachments ra ON ra.id = r.attachment_id
LEFT JOIN attachments a  ON a.id = m.attachment_id`;

function toMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    clientMsgId: row.client_msg_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    type: row.type,
    content: row.content,
    createdAt: row.created_at,
    replyTo: row.reply_to
      ? {
          id: row.reply_to,
          senderName: row.r_sender_name,
          type: row.r_type,
          content: row.r_content || '',
          fileName: row.r_file_name || null,
        }
      : null,
    attachment: row.file_id
      ? {
          id: row.file_id,
          name: row.original_name,
          mime: row.mime_type,
          kind: row.kind,
          size: row.size,
          width: row.width,
          height: row.height,
          url: `/api/files/${row.file_id}`,
        }
      : null,
  };
}

class MessageStore {
  constructor(db) {
    this.db = db;
    this.q = {
      byId: db.prepare(`${SELECT} WHERE m.id = ?`),
      byClientId: db.prepare(`${SELECT} WHERE m.client_msg_id = ?`),
      exists: db.prepare('SELECT id FROM messages WHERE id = ?'),
      senderByClientId: db.prepare('SELECT id, sender_id FROM messages WHERE client_msg_id = ?'),
      // Idempotent insert: a retried client_msg_id is ignored (changes === 0) instead of throwing.
      insertMsgIdem: db.prepare(`INSERT INTO messages
        (client_msg_id, sender_id, sender_name, type, content, reply_to, attachment_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(client_msg_id) DO NOTHING`),
      latest: db.prepare(`${SELECT} ORDER BY m.id DESC LIMIT ?`),
      before: db.prepare(`${SELECT} WHERE m.id < ? ORDER BY m.id DESC LIMIT ?`),
      after: db.prepare(`${SELECT} WHERE m.id > ? ORDER BY m.id ASC LIMIT ?`),
      insertMsg: db.prepare(`INSERT INTO messages
        (client_msg_id, sender_id, sender_name, type, content, reply_to, attachment_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      insertAtt: db.prepare(`INSERT INTO attachments
        (file_id, original_name, mime_type, kind, size, width, height, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      attByFileId: db.prepare('SELECT * FROM attachments WHERE file_id = ?'),
      attById: db.prepare('SELECT * FROM attachments WHERE id = ?'),
      rawById: db.prepare('SELECT id, sender_id, attachment_id FROM messages WHERE id = ?'),
      clearRepliesTo: db.prepare('UPDATE messages SET reply_to = NULL WHERE reply_to = ?'),
      deleteMsg: db.prepare('DELETE FROM messages WHERE id = ?'),
      deleteAtt: db.prepare('DELETE FROM attachments WHERE id = ?'),
      totalBytes: db.prepare('SELECT COALESCE(SUM(size), 0) AS total FROM attachments'),
      count: db.prepare('SELECT COUNT(*) AS n FROM messages'),
    };
    // Running total for quota checks (avoids SUM() over all attachments on every upload).
    this.attachmentBytes = Number(this.q.totalBytes.get().total);
  }

  getById(id) {
    return toMessage(this.q.byId.get(id));
  }

  getByClientMsgId(clientMsgId) {
    return toMessage(this.q.byClientId.get(clientMsgId));
  }

  /**
   * Returns {message, duplicate}. A retried clientMsgId from the same sender
   * returns the already stored message instead of creating a new record.
   */
  checkDuplicate(clientMsgId, senderId) {
    const row = this.q.senderByClientId.get(clientMsgId); // indexed, no joins
    if (!row) return null;
    if (row.sender_id !== senderId) throw new ValidationError('Duplicate message id');
    return { message: this.getById(row.id), duplicate: true };
  }

  assertReplyTarget(replyTo) {
    if (replyTo && !this.q.exists.get(replyTo)) throw new ValidationError('Replied-to message not found');
  }

  insertText({ clientMsgId, senderId, senderName, content, replyTo }) {
    if (replyTo && !this.q.exists.get(replyTo)) {
      const dup = this.checkDuplicate(clientMsgId, senderId);
      if (dup) return dup;
      throw new ValidationError('Replied-to message not found');
    }
    const createdAt = Date.now();
    // Single autocommit statement: one short write transaction per message.
    const r = this.q.insertMsgIdem.run(clientMsgId, senderId, senderName, 'text', content, replyTo, null, createdAt);
    if (r.changes === 0) {
      const dup = this.checkDuplicate(clientMsgId, senderId);
      if (dup) return dup;
      throw new Error('Message insert failed');
    }
    const id = Number(r.lastInsertRowid);
    if (replyTo) return { message: this.getById(id), duplicate: false }; // needs the reply snapshot join
    // Plain messages: build the response from known values instead of re-reading the row.
    return {
      message: { id, clientMsgId, senderId, senderName, type: 'text', content, createdAt, replyTo: null, attachment: null },
      duplicate: false,
    };
  }

  insertFile({ clientMsgId, senderId, senderName, content, replyTo, attachment }) {
    const dup = this.checkDuplicate(clientMsgId, senderId);
    if (dup) return dup;
    this.assertReplyTarget(replyTo);
    const now = Date.now();
    const id = transaction(this.db, () => {
      const a = this.q.insertAtt.run(
        attachment.fileId, attachment.name, attachment.mime, attachment.kind,
        attachment.size, attachment.width ?? null, attachment.height ?? null, now
      );
      const m = this.q.insertMsg.run(
        clientMsgId, senderId, senderName, 'file', content, replyTo, Number(a.lastInsertRowid), now
      );
      return Number(m.lastInsertRowid);
    });
    this.attachmentBytes += attachment.size;
    return { message: this.getById(id), duplicate: false };
  }

  /** Cursor pagination. Always returns messages in ascending id order. */
  page({ before = null, after = null, limit = 50 }) {
    const n = Math.min(Math.max(1, limit), 200);
    let rows;
    if (after !== null) {
      rows = this.q.after.all(after, n + 1);
      const hasMore = rows.length > n;
      return { messages: rows.slice(0, n).map(toMessage), hasMore };
    }
    rows = before !== null ? this.q.before.all(before, n + 1) : this.q.latest.all(n + 1);
    const hasMore = rows.length > n;
    return { messages: rows.slice(0, n).reverse().map(toMessage), hasMore };
  }

  getAttachment(fileId) {
    return this.q.attByFileId.get(fileId) || null;
  }

  totalAttachmentBytes() {
    return this.attachmentBytes;
  }

  count() {
    return Number(this.q.count.get().n);
  }

  /**
   * Delete a message owned by senderId, clearing reply references and removing
   * any associated attachment row. Returns { id, deletedFileId }.
   */
  deleteById(id, senderId) {
    if (!Number.isSafeInteger(id) || id < 1) throw new ValidationError('Invalid message id');
    const result = transaction(this.db, () => {
      const row = this.q.rawById.get(id);
      if (!row) throw new ValidationError('Message not found');
      if (row.sender_id !== senderId) throw new ValidationError('You can only delete your own messages');
      this.q.clearRepliesTo.run(id);
      this.q.deleteMsg.run(id);
      let deletedFileId = null;
      let freedBytes = 0;
      if (row.attachment_id) {
        const att = this.q.attById.get(row.attachment_id);
        if (att) {
          deletedFileId = att.file_id;
          freedBytes = att.size;
        }
        this.q.deleteAtt.run(row.attachment_id);
      }
      return { id, deletedFileId, freedBytes };
    });
    this.attachmentBytes = Math.max(0, this.attachmentBytes - result.freedBytes);
    return result;
  }
}

function createMessagesRouter(store) {
  const router = express.Router();
  // Read-only history endpoint. There is intentionally no edit/delete route.
  router.get('/api/messages', (req, res, next) => {
    try {
      const before = validateCursor(req.query.before);
      const after = validateCursor(req.query.after);
      if (before !== null && after !== null) throw new ValidationError('Use either before or after');
      const limit = req.query.limit === undefined ? 50 : validateCursor(req.query.limit) || 50;
      res.set('Cache-Control', 'no-store');
      res.json(store.page({ before, after, limit }));
    } catch (err) {
      next(err);
    }
  });
  return router;
}

module.exports = { MessageStore, createMessagesRouter, toMessage };
