'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const multer = require('multer');
const { classify, imageSize } = require('./filetypes');
const { RateLimiter } = require('./ratelimit');
const {
  ValidationError, validateId, validateName, validateContent, validateReplyTo, sanitizeFilename,
} = require('./validation');

const FILE_ID_RE = /^[a-f0-9]{32}$/;
const HEAD_BYTES = 128 * 1024;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.expose = true;
  return err;
}

async function readHead(filePath) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

function contentDisposition(type, name) {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%;]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function createUploadRouter({ store, config, broadcast, log }) {
  const router = express.Router();
  const uploadLimiter = new RateLimiter(config.rate.uploads);
  const bytesLimiter = new RateLimiter({
    capacity: config.uploadBytesPerHourPerIp,
    perSec: config.uploadBytesPerHourPerIp / 3600,
  });

  const storage = multer.diskStorage({
    destination: config.tmpDir,
    filename: (_req, _file, cb) => cb(null, crypto.randomBytes(16).toString('hex')),
  });
  const upload = multer({
    storage,
    limits: { fileSize: config.maxFileBytes, files: 1, fields: 8, fieldSize: 24 * 1024, parts: 10 },
  }).single('file');

  const maxMb = Math.round(config.maxFileBytes / 1024 / 1024);

  function preflight(req, _res, next) {
    const ip = req.socket.remoteAddress || 'unknown';
    if (!uploadLimiter.take(ip)) return next(httpError(429, 'Too many uploads. Please wait a moment and retry.'));
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > config.maxFileBytes + 64 * 1024) {
      return next(httpError(413, `File is too large. Maximum size is ${maxMb} MB.`));
    }
    // Allow ~8 KB for multipart overhead; the exact size is re-checked after receipt.
    if (store.totalAttachmentBytes() + Math.max(0, declared - 8192) > config.storageQuotaBytes) {
      return next(httpError(507, 'Server storage quota reached. Upload rejected.'));
    }
    next();
  }

  function receive(req, res, next) {
    upload(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') return next(httpError(413, `File is too large. Maximum size is ${maxMb} MB.`));
        return next(httpError(400, 'Invalid upload: send exactly one file'));
      }
      next(httpError(400, 'Upload failed'));
    });
  }

  router.post('/api/upload', preflight, receive, async (req, res, next) => {
    const tmpPath = req.file ? req.file.path : null;
    let finalPath = null;
    const discard = async () => {
      if (tmpPath) await fsp.rm(tmpPath, { force: true });
      if (finalPath) await fsp.rm(finalPath, { force: true });
    };
    try {
      if (!req.file) throw httpError(400, 'No file received');
      const body = req.body || {};
      const senderId = validateId(body.senderId, 'sender id');
      const senderName = validateName(body.senderName);
      const clientMsgId = validateId(body.clientMsgId, 'message id');
      const content = validateContent(body.caption, { allowEmpty: true });
      const replyTo = validateReplyTo(body.replyTo);

      const dup = store.checkDuplicate(clientMsgId, senderId);
      if (dup) {
        await discard();
        return res.status(200).json({ message: dup.message, duplicate: true });
      }

      const size = req.file.size;
      if (size === 0) throw httpError(400, 'File is empty');
      const name = sanitizeFilename(req.file.originalname);
      const head = await readHead(tmpPath);
      const type = classify(name, head);
      if (!type.ok) throw httpError(415, type.error);

      if (store.totalAttachmentBytes() + size > config.storageQuotaBytes) {
        throw httpError(507, 'Server storage quota reached. Upload rejected.');
      }
      const ip = req.socket.remoteAddress || 'unknown';
      if (!bytesLimiter.take(ip, size)) throw httpError(429, 'Hourly upload quota reached for this device.');

      const fileId = req.file.filename; // server generated, validated below
      if (!FILE_ID_RE.test(fileId)) throw httpError(500, 'Upload failed');
      finalPath = path.join(config.uploadDir, fileId);
      await fsp.rename(tmpPath, finalPath);

      const dims = type.kind === 'image' ? imageSize(head, type.sig) : null;
      const result = store.insertFile({
        clientMsgId, senderId, senderName, content, replyTo,
        attachment: { fileId, name, mime: type.mime, kind: type.kind, size, width: dims?.width, height: dims?.height },
      });
      if (result.duplicate) {
        await fsp.rm(finalPath, { force: true });
        return res.status(200).json({ message: result.message, duplicate: true });
      }
      finalPath = null; // attached: never delete from here on
      log(`upload stored id=${result.message.id} kind=${type.kind} bytes=${size}`);
      broadcast(result.message);
      res.status(201).json({ message: result.message, duplicate: false });
    } catch (err) {
      await discard().catch(() => {});
      next(err instanceof ValidationError ? httpError(400, err.message) : err);
    }
  });

  router.get('/api/files/:fileId', (req, res, next) => {
    const { fileId } = req.params;
    if (!FILE_ID_RE.test(fileId)) return next(httpError(404, 'File not found'));
    const att = store.getAttachment(fileId);
    if (!att) return next(httpError(404, 'File not found'));
    const filePath = path.join(config.uploadDir, fileId);
    if (path.dirname(filePath) !== config.uploadDir || !fs.existsSync(filePath)) {
      return next(httpError(404, 'File not found'));
    }
    const inline = att.kind === 'image' && req.query.download === undefined;
    res.setHeader('Content-Type', att.mime_type);
    res.setHeader('Content-Disposition', contentDisposition(inline ? 'inline' : 'attachment', att.original_name));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.sendFile(fileId, { root: config.uploadDir, dotfiles: 'deny', cacheControl: false }, (err) => {
      if (err && !res.headersSent) next(httpError(404, 'File not found'));
    });
  });

  return router;
}

module.exports = { createUploadRouter, contentDisposition, FILE_ID_RE };
