'use strict';
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS attachments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id       TEXT    NOT NULL UNIQUE,   -- server-generated random name on disk
  original_name TEXT    NOT NULL,          -- sanitized, display only
  mime_type     TEXT    NOT NULL,          -- server-detected, never client supplied
  kind          TEXT    NOT NULL,          -- image | document | audio | video | archive | file
  size          INTEGER NOT NULL,
  width         INTEGER,
  height        INTEGER,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  client_msg_id TEXT    NOT NULL UNIQUE,
  sender_id     TEXT    NOT NULL,
  sender_name   TEXT    NOT NULL,
  type          TEXT    NOT NULL CHECK (type IN ('text', 'file')),
  content       TEXT    NOT NULL DEFAULT '',
  reply_to      INTEGER REFERENCES messages(id),
  attachment_id INTEGER REFERENCES attachments(id),
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);
CREATE INDEX IF NOT EXISTS idx_messages_attachment ON messages(attachment_id);

-- Append-only: the demo deliberately has no deletion.
CREATE TRIGGER IF NOT EXISTS messages_no_delete BEFORE DELETE ON messages
BEGIN SELECT RAISE(ABORT, 'messages are append-only'); END;
CREATE TRIGGER IF NOT EXISTS attachments_no_delete BEFORE DELETE ON attachments
BEGIN SELECT RAISE(ABORT, 'attachments are append-only'); END;
`;

/**
 * Open (or create) the SQLite database. Never drops or clears existing data.
 */
function openDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = FULL;'); // a message is durable before it is acknowledged
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

function ensureDirs(config) {
  for (const dir of [config.dataDir, config.uploadDir, config.tmpDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** Run fn inside an IMMEDIATE transaction. */
function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = { openDatabase, ensureDirs, transaction };
