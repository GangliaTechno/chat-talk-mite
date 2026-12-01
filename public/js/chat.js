// Message state, ordering, history sync and rendering. All DOM is built with
// createElement/textContent — never innerHTML — so user content is always inert.

// ---------- Small DOM + formatting helpers (shared with other modules) ----------
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  const { className, text, attrs, dataset, on } = props;
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : String(v));
  if (dataset) Object.assign(el.dataset, dataset);
  if (on) for (const [k, fn] of Object.entries(on)) el.addEventListener(k, fn);
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

export function makeId() {
  // crypto.randomUUID is unavailable on plain-HTTP LAN origins; getRandomValues works everywhere.
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function extOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

export function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  const chars = parts.length > 1 ? [parts[0], parts[parts.length - 1]] : [parts[0] || '?'];
  return chars.map((p) => Array.from(p)[0] || '').join('').toUpperCase();
}

export function avatarClass(id) {
  let hash = 0;
  for (const c of String(id)) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return `av-${hash % 8}`;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;
function linkify(text) {
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    if (m.index > last) frag.append(text.slice(last, m.index));
    let href = null;
    try {
      const u = new URL(m[0]);
      if (u.protocol === 'http:' || u.protocol === 'https:') href = u.href;
    } catch { /* not a URL */ }
    frag.append(href ? h('a', { text: m[0], attrs: { href, target: '_blank', rel: 'noopener noreferrer nofollow' } }) : m[0]);
    last = m.index + m[0].length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

const dayKey = (ts) => new Date(ts).toDateString();
function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  const opts = { weekday: 'long', month: 'short', day: 'numeric' };
  if (d.getFullYear() !== today.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}
const timeLabel = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const GROUP_WINDOW = 5 * 60 * 1000;
// Bound the rendered message rows (memory + layout cost on low-end phones). Older rows are
// dropped from the DOM only while the reader is at the bottom; scrolling up reloads them
// through the normal cursor pagination. Stored history is never affected.
const MAX_ROWS = 400;
const KEEP_ROWS = 300;

function excerptOf(m) {
  if (m.type === 'file' || m.attachment) {
    const name = m.attachment ? m.attachment.name : m.fileName;
    return `📎 ${name || 'Attachment'}${m.content ? ` — ${m.content}` : ''}`;
  }
  return m.content || '';
}

// ---------- History API ----------
async function fetchPage(params) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== null && v !== undefined));
  const res = await fetch(`/api/messages?${qs}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`History request failed (${res.status})`);
  return res.json();
}

// ---------- Chat view / controller ----------
export class ChatView {
  constructor({ els, getMe, transport, focusInput }) {
    this.els = els;
    this.getMe = getMe;
    this.transport = transport; // { connected(): bool, send(payload, cb) }
    this.focusInput = focusInput;
    this.byId = new Map(); // id -> { msg, el }
    this.ids = []; // sorted server ids
    this.pending = new Map(); // clientMsgId -> pending entry
    this.contiguousId = 0; // we hold every message with id <= this
    this.oldestId = null;
    this.hasOlder = false;
    this.loaded = false;
    this.synced = false;
    this.epoch = 0;
    this.loadingOlder = false;
    this.syncing = null;
    this.unread = 0;
    this.atBottom = true;
    this.replyTarget = null;
    this.incoming = []; // real-time messages / notices waiting for the next frame
    this.flushScheduled = false;

    const sc = els.scroller;
    // Event delegation: one listener per list instead of several per message.
    const onClick = (e) => this.onListClick(e);
    els.list.addEventListener('click', onClick);
    els.pendingList.addEventListener('click', onClick);
    // Image 'load' does not bubble; a single capturing listener keeps the view pinned.
    sc.addEventListener('load', (e) => {
      if (e.target.tagName === 'IMG' && this.atBottom) this.scrollToBottom();
    }, true);
    let ticking = false;
    sc.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        this.onScroll();
      });
    }, { passive: true });
    els.jumpBtn.addEventListener('click', () => this.scrollToBottom(true));
    els.replyCancel.addEventListener('click', () => this.clearReply());
    els.lightboxClose.addEventListener('click', () => els.lightbox.close());
    els.lightbox.addEventListener('click', (e) => { if (e.target === els.lightbox) els.lightbox.close(); });
    els.lightbox.addEventListener('close', () => els.lightboxImg.removeAttribute('src'));
  }

  // ----- Scrolling -----
  isNearBottom(threshold = 120) {
    const sc = this.els.scroller;
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < threshold;
  }

  scrollToBottom(smooth = false) {
    const sc = this.els.scroller;
    sc.scrollTo({ top: sc.scrollHeight, behavior: smooth ? 'smooth' : 'instant' });
    this.atBottom = true;
    this.unread = 0;
    this.updateJump();
  }

  onScroll() {
    this.atBottom = this.isNearBottom();
    if (this.atBottom) this.unread = 0;
    this.updateJump();
    if (this.els.scroller.scrollTop < 300) this.loadOlder();
  }

  updateJump() {
    const far = !this.isNearBottom(400);
    const show = this.unread > 0 ? !this.atBottom : far;
    this.els.jumpBtn.hidden = !show;
    this.els.jumpBtn.classList.toggle('has-unread', this.unread > 0);
    this.els.jumpText.textContent = this.unread > 0
      ? `${this.unread} new message${this.unread === 1 ? '' : 's'}`
      : 'Jump to latest';
  }

  onListClick(e) {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.classList.contains('quote')) {
      this.revealMessage(Number(btn.dataset.replyId));
      return;
    }
    const row = btn.closest('.row');
    const entry = row && row.dataset.id ? this.byId.get(Number(row.dataset.id)) : null;
    if (!entry) return;
    if (btn.classList.contains('reply-btn')) this.setReply(entry.msg);
    else if (btn.classList.contains('del-btn')) this.deleteMessage(entry.msg, btn);
    else if (btn.classList.contains('img-btn') && entry.msg.attachment) this.openImage(entry.msg.attachment);
  }

  // ----- Insertion (dedupe + ordering by server id) -----
  maxId() {
    return this.ids.length ? this.ids[this.ids.length - 1] : 0;
  }

  insert(msg, animate = false) {
    if (!msg || !Number.isInteger(msg.id) || this.byId.has(msg.id)) return false;
    if (this.pending.has(msg.clientMsgId)) this.removePending(msg.clientMsgId);
    const el = this.renderMessage(msg);
    if (animate) el.classList.add('fresh');
    const ids = this.ids;
    let idx;
    if (!ids.length || msg.id > ids[ids.length - 1]) {
      idx = ids.length;
      ids.push(msg.id);
      this.els.list.append(el);
    } else {
      let lo = 0;
      let hi = ids.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ids[mid] < msg.id) lo = mid + 1;
        else hi = mid;
      }
      idx = lo;
      this.els.list.insertBefore(el, this.byId.get(ids[idx]).el);
      ids.splice(idx, 0, msg.id);
    }
    this.byId.set(msg.id, { msg, el });
    this.decorate(idx);
    if (idx + 1 < ids.length) this.decorate(idx + 1);
    if (this.oldestId === null || msg.id < this.oldestId) this.oldestId = msg.id;
    this.updateEmpty();
    return true;
  }

  /** Date separators + grouping depend only on the previous message. */
  decorate(idx) {
    const { msg, el } = this.byId.get(this.ids[idx]);
    const prev = idx > 0 ? this.byId.get(this.ids[idx - 1]).msg : null;
    const newDay = !prev || dayKey(prev.createdAt) !== dayKey(msg.createdAt);
    const grouped = Boolean(prev && !newDay && prev.senderId === msg.senderId
      && msg.createdAt - prev.createdAt < GROUP_WINDOW && !msg.replyTo);
    el.classList.toggle('grouped', grouped);
    const sep = el.querySelector(':scope > .date-sep');
    if (newDay && !sep) el.prepend(h('div', { className: 'date-sep', text: dayLabel(msg.createdAt) }));
    else if (!newDay && sep) sep.remove();
  }

  // ----- Rendering -----
  renderMessage(msg) {
    const own = msg.senderId === this.getMe().clientId;
    const bubble = h('div', { className: 'bubble' });
    if (!own) bubble.append(h('div', { className: 'sender', text: msg.senderName }));
    if (msg.replyTo) bubble.append(this.renderQuote(msg.replyTo));
    if (msg.attachment) bubble.append(this.renderAttachment(msg.attachment));
    if (msg.content) bubble.append(h('div', { className: 'text' }, linkify(msg.content)));
    bubble.append(h('div', { className: 'meta' },
      h('time', { text: timeLabel(msg.createdAt), attrs: { datetime: new Date(msg.createdAt).toISOString(), title: new Date(msg.createdAt).toLocaleString() } }),
      own ? h('span', { text: '✓', attrs: { 'aria-label': 'Delivered', title: 'Saved on server' } }) : null));
    const avatar = own ? null : h('span', { className: `avatar ${avatarClass(msg.senderId)}`, text: initials(msg.senderName), attrs: { 'aria-hidden': 'true' } });
    const replyBtn = h('button', {
      className: 'reply-btn', text: '↩\uFE0E',
      attrs: { type: 'button', title: 'Reply', 'aria-label': `Reply to ${msg.senderName}` },
    });
    const actions = [replyBtn];
    if (own) {
      actions.push(h('button', {
        className: 'del-btn', text: '✕',
        attrs: { type: 'button', title: 'Delete message', 'aria-label': 'Delete message' },
      }));
    }
    return h('div', { className: `row ${own ? 'own' : 'other'}`, dataset: { id: String(msg.id) } },
      h('div', { className: 'msg' }, avatar, bubble, h('div', { className: 'msg-actions' }, actions)));
  }

  renderQuote(r) {
    return h('button', {
      className: 'quote',
      dataset: { replyId: String(r.id) },
      attrs: { type: 'button', 'aria-label': `Show replied message from ${r.senderName}` },
    }, h('strong', { text: r.senderName || 'Unknown' }), h('span', { text: excerptOf(r) }));
  }

  renderAttachment(a) {
    if (a.kind === 'image') {
      const img = h('img', { attrs: { src: a.url, alt: a.name, loading: 'lazy', decoding: 'async' } });
      if (a.width && a.height) {
        const scale = Math.min(1, 300 / a.width, 340 / a.height);
        img.style.width = `${Math.max(40, Math.round(a.width * scale))}px`;
        img.style.aspectRatio = `${a.width} / ${a.height}`;
      } else {
        img.classList.add('noratio');
      }
      return h('button', {
        className: 'img-btn',
        attrs: { type: 'button', 'aria-label': `Open image ${a.name}` },
      }, img);
    }
    return this.fileCard(a.name, a.size, a.kind, a.url);
  }

  fileCard(name, size, kind, url) {
    const ext = (extOf(name) || 'file').slice(0, 4);
    const children = [
      h('span', { className: `file-ext k-${kind}`, text: ext, attrs: { 'aria-hidden': 'true' } }),
      h('span', { className: 'file-meta' },
        h('span', { className: 'file-name', text: name }),
        h('span', { className: 'file-sub', text: `${formatSize(size)} · ${ext.toUpperCase()}` })),
    ];
    if (!url) return h('div', { className: 'file-card' }, children);
    children.push(h('span', { className: 'file-dl', text: '⤓', attrs: { 'aria-hidden': 'true' } }));
    return h('a', {
      className: 'file-card',
      attrs: { href: `${url}?download=1`, download: name, 'aria-label': `Download ${name}, ${formatSize(size)}` },
    }, children);
  }

  openImage(a) {
    const { lightbox, lightboxImg, lightboxName, lightboxDownload } = this.els;
    lightboxImg.src = a.url;
    lightboxImg.alt = a.name;
    lightboxName.textContent = `${a.name} · ${formatSize(a.size)}`;
    lightboxDownload.href = `${a.url}?download=1`;
    lightboxDownload.setAttribute('download', a.name);
    lightbox.showModal();
  }

  async revealMessage(id) {
    for (let i = 0; i < 20 && !this.byId.has(id) && this.hasOlder; i++) await this.loadOlder();
    const entry = this.byId.get(id);
    if (!entry) return;
    entry.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    entry.el.classList.remove('flash');
    void entry.el.offsetWidth;
    entry.el.classList.add('flash');
  }

  addSystem(text) {
    if (!this.loaded) return;
    this.enqueue({ system: text }); // batched with real-time messages (one layout pass per frame)
  }

  updateEmpty() {
    this.els.empty.hidden = !(this.loaded && this.ids.length === 0 && this.pending.size === 0);
  }

  setHistoryStatus(text, action) {
    const box = this.els.historyStatus;
    box.replaceChildren();
    if (text) box.append(text);
    if (action) box.append(' ', h('button', { text: action.label, attrs: { type: 'button' }, on: { click: action.run } }));
  }

  refreshHistoryStatus() {
    if (this.hasOlder) this.setHistoryStatus('', { label: 'Load earlier messages', run: () => this.loadOlder() });
    else this.setHistoryStatus(this.ids.length ? 'This is the beginning of the conversation.' : '');
  }

  // ----- Reply -----
  setReply(msg) {
    this.replyTarget = msg;
    this.els.replyName.textContent = msg.senderName;
    this.els.replyExcerpt.textContent = excerptOf(msg);
    this.els.replyBar.hidden = false;
    this.focusInput();
  }

  clearReply() {
    this.replyTarget = null;
    this.els.replyBar.hidden = true;
  }

  takeReply() {
    const r = this.replyTarget;
    this.clearReply();
    return r;
  }

  // ----- Pending (optimistic) messages -----
  addPending({ clientMsgId, kind, content, reply, file }) {
    const bubble = h('div', { className: 'bubble' });
    if (reply) bubble.append(this.renderQuote({ id: reply.id, senderName: reply.senderName, content: reply.content, type: reply.type, fileName: reply.attachment?.name }));
    let objectUrl = null;
    let progress = null;
    if (file) {
      if (/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
        objectUrl = URL.createObjectURL(file);
        bubble.append(h('div', { className: 'img-btn' }, h('img', { attrs: { src: objectUrl, alt: file.name } })));
      } else {
        bubble.append(this.fileCard(file.name, file.size, 'file', null));
      }
      progress = h('span');
      bubble.append(h('div', { className: 'progress', attrs: { role: 'progressbar', 'aria-label': `Uploading ${file.name}` } }, progress));
    }
    if (content) bubble.append(h('div', { className: 'text' }, linkify(content)));
    const status = h('span', { text: 'Sending…' });
    const meta = h('div', { className: 'meta' }, status);
    bubble.append(meta);
    const el = h('div', { className: 'row own pending' }, h('div', { className: 'msg' }, bubble));
    this.els.pendingList.append(el);
    const entry = { clientMsgId, kind, content, replyTo: reply ? reply.id : null, file, el, status, meta, progress, objectUrl, state: 'sending', retry: null };
    this.pending.set(clientMsgId, entry);
    this.updateEmpty();
    this.scrollToBottom();
    return entry;
  }

  setPendingStatus(clientMsgId, state, text, onRetry) {
    const p = this.pending.get(clientMsgId);
    if (!p) return;
    p.state = state;
    p.status.textContent = text;
    p.status.className = state === 'failed' ? 'status-failed' : '';
    p.meta.querySelector('.retry')?.remove();
    if (onRetry) {
      p.retry = onRetry;
      p.meta.append(h('button', { className: 'retry', text: 'Retry', attrs: { type: 'button' }, on: { click: onRetry } }));
    }
  }

  setPendingProgress(clientMsgId, fraction) {
    const p = this.pending.get(clientMsgId);
    if (!p || !p.progress) return;
    const pct = Math.round(fraction * 100);
    p.progress.style.width = `${pct}%`;
    p.status.textContent = pct < 100 ? `Uploading ${pct}%` : 'Processing…';
  }

  removePending(clientMsgId) {
    const p = this.pending.get(clientMsgId);
    if (!p) return;
    p.el.remove();
    if (p.objectUrl) URL.revokeObjectURL(p.objectUrl);
    this.pending.delete(clientMsgId);
  }

  /** Called with the server-confirmed message (ack or upload response). */
  confirm(message) {
    const stick = this.isNearBottom();
    if (!this.insert(message)) this.removePending(message.clientMsgId);
    if (stick) {
      this.scrollToBottom();
      this.trimWindow();
    }
    this.updateEmpty();
  }

  // ----- Text sending with idempotent retries -----
  sendText(content) {
    const reply = this.takeReply();
    const entry = this.addPending({ clientMsgId: makeId(), kind: 'text', content, reply });
    this.deliver(entry);
  }

  deliver(p) {
    if (!this.transport.connected()) {
      this.setPendingStatus(p.clientMsgId, 'queued', 'Waiting for connection…');
      return;
    }
    this.setPendingStatus(p.clientMsgId, 'sending', 'Sending…');
    const payload = { clientMsgId: p.clientMsgId, content: p.content, replyTo: p.replyTo };
    this.transport.send(payload, (err, res) => {
      if (err) {
        // Timed out: keep it queued; it is retried on reconnect with the same id (no duplicates).
        this.setPendingStatus(p.clientMsgId, 'queued', 'Not confirmed yet', () => this.deliver(p));
        return;
      }
      if (res && res.ok) return this.confirm(res.message);
      this.setPendingStatus(p.clientMsgId, 'failed', (res && res.error) || 'Failed to send', () => this.deliver(p));
    });
  }

  flushQueue() {
    for (const p of this.pending.values()) if (p.kind === 'text' && p.state === 'queued') this.deliver(p);
  }

  // ----- History: initial load, pagination, reconnect sync -----
  async loadInitial() {
    this.setHistoryStatus('Loading messages…');
    try {
      const page = await fetchPage({ limit: 50 });
      for (const m of page.messages) this.insert(m);
      this.hasOlder = page.hasMore;
      this.contiguousId = Math.max(this.contiguousId, this.maxId());
      this.loaded = true;
      this.refreshHistoryStatus();
      this.updateEmpty();
      this.scrollToBottom();
      return true;
    } catch {
      this.setHistoryStatus('Could not load messages.', { label: 'Try again', run: () => this.onJoined() });
      return false;
    }
  }

  /** After (re)joining: fetch everything newer than what we already hold contiguously. */
  async onJoined() {
    if (this.syncing) return this.syncing;
    const epoch = this.epoch;
    this.syncing = (async () => {
      const ok = this.loaded ? await this.syncMissed() : await this.loadInitial();
      if (ok && epoch === this.epoch) {
        this.contiguousId = Math.max(this.contiguousId, this.maxId());
        this.synced = true;
      }
      this.flushQueue();
    })().finally(() => { this.syncing = null; });
    return this.syncing;
  }

  async syncMissed() {
    const stick = this.isNearBottom();
    const me = this.getMe().clientId;
    let cursor = this.contiguousId;
    let added = 0;
    try {
      for (let i = 0; i < 100; i++) {
        const page = await fetchPage({ after: cursor, limit: 200 });
        for (const m of page.messages) if (this.insert(m) && m.senderId !== me) added++;
        if (page.messages.length) cursor = page.messages[page.messages.length - 1].id;
        if (!page.hasMore) break;
      }
      this.contiguousId = Math.max(this.contiguousId, cursor);
    } catch {
      return false;
    }
    if (stick) this.scrollToBottom();
    else if (added) {
      this.unread += added;
      this.updateJump();
    }
    return true;
  }

  onDisconnected() {
    this.epoch++;
    this.synced = false;
  }

  async loadOlder() {
    if (this.loadingOlder || !this.hasOlder || this.oldestId === null) return;
    this.loadingOlder = true;
    this.setHistoryStatus('Loading earlier messages…');
    try {
      const page = await fetchPage({ before: this.oldestId, limit: 50 });
      const sc = this.els.scroller;
      const prevHeight = sc.scrollHeight;
      const prevTop = sc.scrollTop;
      for (const m of page.messages) this.insert(m);
      this.hasOlder = page.hasMore;
      sc.scrollTop = prevTop + (sc.scrollHeight - prevHeight); // keep the reader's place
      this.refreshHistoryStatus();
    } catch {
      this.setHistoryStatus('Could not load earlier messages.', { label: 'Retry', run: () => this.loadOlder() });
    } finally {
      this.loadingOlder = false;
    }
  }

  /** Real-time message from the socket. Sync bookkeeping is immediate; DOM work is batched per frame. */
  receive(msg) {
    if (this.synced && msg.id > this.contiguousId) this.contiguousId = msg.id;
    this.enqueue(msg);
  }

  enqueue(item) {
    this.incoming.push(item);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    const run = () => { if (this.flushScheduled) this.flushIncoming(); };
    requestAnimationFrame(run);
    setTimeout(run, 500); // rAF is paused in background tabs; still drain the queue
  }

  flushIncoming() {
    this.flushScheduled = false;
    const batch = this.incoming;
    this.incoming = [];
    const stick = this.isNearBottom(); // single layout read for the whole batch
    const me = this.getMe().clientId;
    const animate = batch.length < 20;
    let others = 0;
    let own = false;
    let any = false;
    for (const item of batch) {
      if (item.system) {
        this.els.list.append(h('div', { className: 'system', text: item.system }));
        any = true;
      } else if (this.insert(item, animate)) {
        any = true;
        if (item.senderId === me) own = true;
        else others++;
      }
    }
    if (!any || !this.loaded) return;
    if (stick || own) {
      this.scrollToBottom();
      this.trimWindow();
    } else if (others) {
      this.unread += others;
      this.updateJump();
    }
  }

  /** Keep at most MAX_ROWS rendered rows; only while the reader is at the bottom. */
  trimWindow() {
    if (this.ids.length <= MAX_ROWS || !this.atBottom || this.loadingOlder) return;
    const cut = this.ids.length - KEEP_ROWS;
    const firstKept = this.byId.get(this.ids[cut]).el;
    const list = this.els.list;
    while (list.firstChild && list.firstChild !== firstKept) list.firstChild.remove();
    for (let i = 0; i < cut; i++) this.byId.delete(this.ids[i]);
    this.ids.splice(0, cut);
    this.oldestId = this.ids[0];
    this.hasOlder = true; // trimmed rows are reloaded on demand via ?before=
    this.decorate(0);
    this.refreshHistoryStatus();
    this.scrollToBottom();
  }

  deleteMessage(msg, btn) {
    if (!this.transport.connected() || !this.transport.remove) return;
    if (btn) btn.disabled = true;
    this.transport.remove(msg.id, (err, res) => {
      if (err || !res || !res.ok) {
        if (btn) btn.disabled = false;
        return;
      }
      this.removeMessage(msg.id);
    });
  }

  removeMessage(id) {
    const entry = this.byId.get(id);
    if (!entry) return;
    const idx = this.ids.indexOf(id);
    entry.el.remove();
    this.byId.delete(id);
    if (idx !== -1) this.ids.splice(idx, 1);
    if (idx !== -1 && idx < this.ids.length) this.decorate(idx);
    if (this.replyTarget && this.replyTarget.id === id) this.clearReply();
    this.oldestId = this.ids.length ? this.ids[0] : null;
    this.updateEmpty();
    if (this.loaded && !this.ids.length) this.refreshHistoryStatus();
  }
}
