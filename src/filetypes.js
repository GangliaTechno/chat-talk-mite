'use strict';
/**
 * Server-side file type detection. Client-supplied MIME types are ignored;
 * the type is derived from the (sanitized) extension AND the file's magic bytes.
 */

const ALLOWED = {
  jpg: { mime: 'image/jpeg', kind: 'image', sig: 'jpeg' },
  jpeg: { mime: 'image/jpeg', kind: 'image', sig: 'jpeg' },
  png: { mime: 'image/png', kind: 'image', sig: 'png' },
  gif: { mime: 'image/gif', kind: 'image', sig: 'gif' },
  webp: { mime: 'image/webp', kind: 'image', sig: 'webp' },
  pdf: { mime: 'application/pdf', kind: 'document', sig: 'pdf' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'document', sig: 'zip' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'document', sig: 'zip' },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', kind: 'document', sig: 'zip' },
  txt: { mime: 'text/plain; charset=utf-8', kind: 'document', sig: 'text' },
  mp3: { mime: 'audio/mpeg', kind: 'audio', sig: 'mp3' },
  wav: { mime: 'audio/wav', kind: 'audio', sig: 'wav' },
  mp4: { mime: 'video/mp4', kind: 'video', sig: 'mp4' },
  webm: { mime: 'video/webm', kind: 'video', sig: 'webm' },
  zip: { mime: 'application/zip', kind: 'archive', sig: 'zip' },
};

const BLOCKED_EXT = new Set(`
exe dll com bat cmd msi msp msc scr cpl pif ps1 psm1 vbs vbe js jse mjs cjs wsf wsh ws hta jar class
sh bash zsh csh ksh fish command app apk ipa dmg pkg deb rpm run bin elf so dylib out
html htm xhtml shtml mht mhtml svg svgz xml xsl xslt php phtml py pyc pl rb cgi asp aspx jsp lnk reg inf scf url desktop
`.trim().split(/\s+/));

const DANGEROUS_SIGS = new Set(['pe', 'elf', 'macho', 'shebang', 'html', 'svg', 'xml']);

function ascii(buf, start, end) {
  return buf.subarray(start, end).toString('latin1');
}

function detectSignature(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if (buf.length >= 6 && (ascii(buf, 0, 6) === 'GIF87a' || ascii(buf, 0, 6) === 'GIF89a')) return 'gif';
  if (buf.length >= 12 && ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 12) === 'WEBP') return 'webp';
  if (buf.length >= 12 && ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 12) === 'WAVE') return 'wav';
  if (buf.length >= 5 && ascii(buf, 0, 5) === '%PDF-') return 'pdf';
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && [0x0304, 0x0506, 0x0708].includes(buf.readUInt16BE(2))) return 'zip';
  if (buf.length >= 3 && ascii(buf, 0, 3) === 'ID3') return 'mp3';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3';
  if (buf.length >= 12 && ascii(buf, 4, 8) === 'ftyp') return 'mp4';
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x1a45dfa3) return 'webm';
  // Executables
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return 'pe';
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x7f454c46) return 'elf';
  if (buf.length >= 4 && [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(buf.readUInt32BE(0))) return 'macho';
  if (buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21) return 'shebang';
  // Markup that a browser could execute
  const head = buf.subarray(0, 1024).toString('utf8').replace(/^﻿/, '').trimStart().toLowerCase();
  if (/^<!doctype\s+html|^<html|^<head|^<body|^<script|^<iframe/.test(head)) return 'html';
  if (/^<svg/.test(head) || (/^<\?xml/.test(head) && head.includes('<svg'))) return 'svg';
  if (/^<\?xml/.test(head)) return 'xml';
  if (looksLikeText(buf)) return 'text';
  return null;
}

function looksLikeText(buf) {
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample.length === 8192 ? sample.subarray(0, 8180) : sample);
    return true;
  } catch {
    return false;
  }
}

function extensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * Decide whether a file is acceptable and how it may be served.
 * Returns { ok: true, mime, kind } or { ok: false, error }.
 */
function classify(name, head) {
  const ext = extensionOf(name);
  // Reject dangerous extensions outright; content is checked separately below.
  if (BLOCKED_EXT.has(ext)) {
    return { ok: false, error: 'Executable, script, HTML and SVG files are not allowed' };
  }
  const sig = detectSignature(head);
  if (DANGEROUS_SIGS.has(sig)) {
    return { ok: false, error: 'File content looks like an executable, script, HTML or SVG and was rejected' };
  }
  const known = ALLOWED[ext];
  if (known) {
    if (known.sig !== sig) {
      return { ok: false, error: `File content does not match the .${ext} extension` };
    }
    return { ok: true, mime: known.mime, kind: known.kind, sig };
  }
  // Other non-executable types: accepted as opaque downloads only.
  return { ok: true, mime: 'application/octet-stream', kind: 'file', sig };
}

/** Read pixel dimensions from image headers (best effort, no decoding). */
function imageSize(buf, sig) {
  try {
    if (sig === 'png' && buf.length >= 24) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (sig === 'gif' && buf.length >= 10) return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    if (sig === 'webp' && buf.length >= 30) {
      const chunk = ascii(buf, 12, 16);
      if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (chunk === 'VP8L') {
        const b = buf.readUInt32LE(21);
        return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) };
      }
      if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (sig === 'jpeg') {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        }
        i += 2 + len;
      }
    }
  } catch {
    /* fall through */
  }
  return null;
}

module.exports = { ALLOWED, BLOCKED_EXT, classify, detectSignature, imageSize, extensionOf };
