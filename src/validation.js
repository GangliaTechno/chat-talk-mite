'use strict';

const MAX_NAME = 40;
const MAX_MESSAGE = 5000;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
// C0/C1 controls (except \t and \n) plus bidi overrides that enable spoofing.
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩]/g;

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.status = 400;
  }
}

function charLength(s) {
  let n = 0;
  for (const _ of s) n++; // count code points, not UTF-16 units
  return n;
}

function validateName(value) {
  if (typeof value !== 'string') throw new ValidationError('Name is required');
  const name = value.replace(CONTROL_RE, '').replace(/\s+/g, ' ').trim();
  if (!name) throw new ValidationError('Name is required');
  if (charLength(name) > MAX_NAME) throw new ValidationError(`Name must be at most ${MAX_NAME} characters`);
  return name;
}

function validateId(value, label = 'id') {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new ValidationError(`Invalid ${label}`);
  return value;
}

function validateContent(value, { allowEmpty = false } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw new ValidationError('Message must be text');
  if (value.length > MAX_MESSAGE * 2) throw new ValidationError(`Message must be at most ${MAX_MESSAGE} characters`);
  const content = value.replace(/\r\n?/g, '\n').replace(CONTROL_RE, '').trim();
  if (!content && !allowEmpty) throw new ValidationError('Message cannot be empty');
  if (charLength(content) > MAX_MESSAGE) throw new ValidationError(`Message must be at most ${MAX_MESSAGE} characters`);
  return content;
}

function validateReplyTo(value) {
  if (value === undefined || value === null || value === '' || value === 0) return null;
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 1) throw new ValidationError('Invalid reply reference');
  return n;
}

function validateCursor(value) {
  if (value === undefined || value === '') return null;
  if (!/^\d{1,15}$/.test(String(value))) throw new ValidationError('Invalid cursor');
  return Number(value);
}

/** Display-only filename: strip any path, control chars and reserved characters. */
function sanitizeFilename(value) {
  let name = typeof value === 'string' ? value : '';
  name = name.split(/[\\/]/).pop() || '';
  name = name.replace(CONTROL_RE, '').replace(/[<>:"|?*\u0000]/g, '_').replace(/\s+/g, ' ').trim();
  name = name.replace(/^\.+/, ''); // no hidden / relative names
  if (charLength(name) > 180) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
    name = Array.from(name).slice(0, 170).join('') + ext;
  }
  return name || 'file';
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

module.exports = {
  MAX_NAME,
  MAX_MESSAGE,
  ValidationError,
  validateName,
  validateId,
  validateContent,
  validateReplyTo,
  validateCursor,
  sanitizeFilename,
  isPlainObject,
};
