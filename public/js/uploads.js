// File selection, preview tray, drag-and-drop, clipboard paste and HTTP uploads
// with progress + retry. Files never travel over the socket.
import { h, makeId, formatSize, extOf } from './chat.js';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const BLOCKED = new Set(`exe dll com bat cmd msi msp msc scr cpl pif ps1 psm1 vbs vbe js jse mjs cjs wsf wsh ws hta jar class
sh bash zsh csh ksh fish command app apk ipa dmg pkg deb rpm run bin elf so dylib out html htm xhtml shtml mht mhtml
svg svgz xml xsl xslt php phtml py pyc pl rb cgi asp aspx jsp lnk reg inf scf url desktop`.split(/\s+/));
const PREVIEWABLE = /^image\/(png|jpeg|gif|webp)$/;

function precheck(file) {
  if (file.size === 0) return 'File is empty';
  if (file.size > MAX_FILE_BYTES) return `Too large (${formatSize(file.size)}). Max 25 MB.`;
  if (BLOCKED.has(extOf(file.name))) return 'This file type is not allowed';
  return null;
}

export class UploadManager {
  constructor({ chat, getMe, els, onChange }) {
    this.chat = chat;
    this.getMe = getMe;
    this.els = els;
    this.onChange = onChange;
    this.queue = []; // files selected but not yet sent
    this.chain = Promise.resolve(); // uploads run one at a time, in order

    els.attachBtn.addEventListener('click', () => els.fileInput.click());
    els.fileInput.addEventListener('change', () => {
      this.addFiles(els.fileInput.files);
      els.fileInput.value = '';
    });

    // Clipboard images (screenshots etc.)
    els.input.addEventListener('paste', (e) => {
      const files = Array.from(e.clipboardData?.files || []);
      if (!files.length) return;
      e.preventDefault();
      this.addFiles(files.map((f) => (f.name && f.name !== 'image.png' ? f
        : new File([f], `pasted-${new Date().toISOString().replace(/[:.]/g, '-')}.${extOf(f.name) || 'png'}`, { type: f.type }))));
    });

    // Drag and drop anywhere over the chat area
    let depth = 0;
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    els.dropZone.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      els.dropOverlay.hidden = false;
    });
    els.dropZone.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    els.dropZone.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) els.dropOverlay.hidden = true;
    });
    els.dropZone.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      els.dropOverlay.hidden = true;
      this.addFiles(e.dataTransfer.files);
    });
  }

  addFiles(list) {
    for (const file of Array.from(list || [])) {
      if (this.queue.length >= 10) break;
      const item = { key: makeId(), file, error: precheck(file), preview: null };
      if (!item.error && PREVIEWABLE.test(file.type)) item.preview = URL.createObjectURL(file);
      this.queue.push(item);
    }
    this.renderTray();
    this.els.input.focus();
  }

  removeItem(key) {
    const i = this.queue.findIndex((q) => q.key === key);
    if (i < 0) return;
    if (this.queue[i].preview) URL.revokeObjectURL(this.queue[i].preview);
    this.queue.splice(i, 1);
    this.renderTray();
  }

  renderTray() {
    const tray = this.els.tray;
    tray.replaceChildren(...this.queue.map((q) => {
      const thumb = q.preview
        ? h('img', { attrs: { src: q.preview, alt: '' } })
        : h('span', { className: 'file-ext k-file', text: (extOf(q.file.name) || 'file').slice(0, 4) });
      return h('div', { className: `tray-item${q.error ? ' invalid' : ''}` },
        thumb,
        h('span', { className: 'tname', text: q.file.name, attrs: { title: q.file.name } }),
        q.error ? h('span', { className: 'terr', text: q.error }) : h('span', { className: 'tsize', text: formatSize(q.file.size) }),
        h('button', {
          className: 'tray-remove', text: '×',
          attrs: { type: 'button', 'aria-label': `Remove ${q.file.name}` },
          on: { click: () => this.removeItem(q.key) },
        }));
    }));
    tray.hidden = this.queue.length === 0;
    this.onChange?.();
  }

  hasQueued() {
    return this.queue.length > 0;
  }

  validCount() {
    return this.queue.filter((q) => !q.error).length;
  }

  /** Send all valid queued files; caption + reply attach to the first one. */
  sendQueued(caption, reply) {
    const valid = this.queue.filter((q) => !q.error);
    for (const q of this.queue) if (q.preview) URL.revokeObjectURL(q.preview);
    this.queue = [];
    this.renderTray();
    valid.forEach((q, i) => {
      const entry = this.chat.addPending({
        clientMsgId: makeId(),
        kind: 'file',
        content: i === 0 ? caption : '',
        reply: i === 0 ? reply : null,
        file: q.file,
      });
      this.enqueue(entry);
    });
    return valid.length;
  }

  enqueue(entry) {
    this.chat.setPendingStatus(entry.clientMsgId, 'sending', 'Waiting to upload…');
    this.chain = this.chain.then(() => this.upload(entry));
  }

  upload(entry) {
    return new Promise((resolve) => {
      const me = this.getMe();
      const id = entry.clientMsgId;
      const form = new FormData();
      form.append('clientMsgId', id);
      form.append('senderId', me.clientId);
      form.append('senderName', me.name);
      form.append('caption', entry.content || '');
      if (entry.replyTo) form.append('replyTo', String(entry.replyTo));
      form.append('file', entry.file, entry.file.name);

      const fail = (msg) => {
        entry.autoRetries = 0;
        this.chat.setPendingStatus(id, 'failed', msg, () => this.enqueue(entry));
        resolve();
      };
      // Server busy (429/503 + Retry-After) or a dropped connection: retry automatically
      // with jitter a few times before asking the user. The same clientMsgId keeps it idempotent.
      const retryLater = (seconds, label) => {
        entry.autoRetries = (entry.autoRetries || 0) + 1;
        const wait = Math.round(seconds * 1000 * (1 + Math.random()));
        this.chat.setPendingStatus(id, 'sending', `${label} — retrying in ${Math.ceil(wait / 1000)} s`);
        setTimeout(() => this.upload(entry).then(resolve), wait);
      };
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload');
      xhr.responseType = 'json';
      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable) this.chat.setPendingProgress(id, e.loaded / e.total);
      });
      xhr.addEventListener('load', () => {
        const body = xhr.response || {};
        if ((xhr.status === 200 || xhr.status === 201) && body.message) {
          this.chat.confirm(body.message);
          resolve();
        } else if ((xhr.status === 429 || xhr.status === 503) && (entry.autoRetries || 0) < 6) {
          retryLater(Number(xhr.getResponseHeader('Retry-After')) || 3, 'Server busy');
        } else {
          fail(body.error || `Upload failed (HTTP ${xhr.status})`);
        }
      });
      xhr.addEventListener('error', () => {
        if ((entry.autoRetries || 0) < 3) retryLater(2 * ((entry.autoRetries || 0) + 1), 'Connection problem');
        else fail('Network error — check the connection and retry');
      });
      xhr.addEventListener('abort', () => fail('Upload cancelled'));
      this.chat.setPendingStatus(id, 'sending', 'Uploading 0%');
      xhr.send(form);
    });
  }
}
