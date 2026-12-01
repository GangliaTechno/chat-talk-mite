// Entry point: identity, welcome screen, socket lifecycle, presence, typing,
// composer, theme and mobile layout.
import { ChatView, h, makeId, initials, avatarClass } from './chat.js';
import { UploadManager } from './uploads.js';

const $ = (id) => document.getElementById(id);
const storage = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

// ---------- Identity (display name + random client id; NOT authentication) ----------
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
let clientId = storage.get('chat.clientId');
if (!clientId || !ID_RE.test(clientId)) {
  clientId = makeId();
  storage.set('chat.clientId', clientId);
}
const me = { clientId, name: '' };

function cleanName(value) {
  const name = String(value || '').replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
  if (!name) return { error: 'Please enter a name' };
  if (Array.from(name).length > 40) return { error: 'Name must be at most 40 characters' };
  return { name };
}

// ---------- Theme ----------
const root = document.documentElement;
const savedTheme = storage.get('chat.theme');
if (savedTheme === 'light' || savedTheme === 'dark') root.dataset.theme = savedTheme;
$('theme-toggle').addEventListener('click', () => {
  const current = root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const next = current === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  storage.set('chat.theme', next);
});

// ---------- Keep layout above the mobile keyboard ----------
if (window.visualViewport) {
  const fit = () => {
    root.style.setProperty('--app-height', `${Math.round(window.visualViewport.height)}px`);
    window.scrollTo(0, 0);
  };
  window.visualViewport.addEventListener('resize', fit);
  fit();
}

// ---------- Welcome ----------
const MAX_UNSENT = 50; // bound the offline queue
let started = false;
const nameInput = $('name-input');
const joinBtn = $('join-btn');
$('join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const r = cleanName(nameInput.value);
  $('name-error').textContent = r.error || '';
  if (r.error) return nameInput.focus();
  me.name = r.name;
  storage.set('chat.name', r.name);
  startChat();
});
if (joinBtn) {
  joinBtn.disabled = false;
  joinBtn.textContent = 'Join chat';
}
const savedName = storage.get('chat.name');
if (savedName && cleanName(savedName).name) {
  me.name = cleanName(savedName).name;
  startChat();
} else {
  nameInput.focus();
}

// ---------- Chat ----------
function startChat() {
  if (started) return; // exactly one socket (and one set of listeners) per tab
  started = true;
  $('welcome').hidden = true;
  $('chat').hidden = false;
  renderMe();

  const input = $('message-input');
  const sendBtn = $('send-btn');
  const connEl = $('conn-status');
  const banner = $('banner');

  if (typeof window.io !== 'function') {
    connEl.dataset.state = 'offline';
    $('conn-text').textContent = 'Offline';
    showBanner('Could not load the real-time client. Check that the server is running, then refresh.', 'error');
    return;
  }

  const socket = window.io({
    transports: ['websocket', 'polling'], // WebSocket first, long-polling fallback
    tryAllTransports: true,
    // Exponential backoff (1 s → 10 s) with ±50 % jitter, so 100 devices do not
    // reconnect in lock-step after a server restart or Wi-Fi blip.
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10000,
    randomizationFactor: 0.5,
    timeout: 10000,
  });

  const chat = new ChatView({
    getMe: () => me,
    focusInput: () => input.focus(),
    transport: {
      connected: () => socket.connected && joined,
      send: (payload, cb) => socket.timeout(10000).emit('message:send', payload, cb),
      remove: (id, cb) => socket.timeout(10000).emit('message:delete', { id }, cb),
    },
    els: {
      scroller: $('messages'), list: $('message-list'), pendingList: $('pending-list'), empty: $('empty-state'),
      historyStatus: $('history-status'), jumpBtn: $('jump-latest'), jumpText: $('jump-text'),
      replyBar: $('reply-bar'), replyName: $('reply-name'), replyExcerpt: $('reply-excerpt'), replyCancel: $('reply-cancel'),
      lightbox: $('lightbox'), lightboxImg: $('lightbox-img'), lightboxName: $('lightbox-name'),
      lightboxDownload: $('lightbox-download'), lightboxClose: $('lightbox-close'),
    },
  });

  const uploads = new UploadManager({
    chat,
    getMe: () => me,
    onChange: updateSendState,
    els: {
      tray: $('attach-tray'), fileInput: $('file-input'), attachBtn: $('attach-btn'), input,
      dropZone: $('main'), dropOverlay: $('drop-overlay'),
    },
  });

  // ----- Connection lifecycle -----
  let joined = false;
  function setConn(state, text) {
    connEl.dataset.state = state;
    $('conn-text').textContent = text;
  }
  function showBanner(text, kind = 'info') {
    banner.textContent = text;
    banner.dataset.kind = kind;
    banner.hidden = false;
  }
  function join() {
    setConn('connecting', 'Joining…');
    socket.timeout(8000).emit('join', { clientId: me.clientId, name: me.name }, (err, res) => {
      if (err) {
        if (socket.connected) setTimeout(join, 1000);
        return;
      }
      if (!res || !res.ok) {
        setConn('offline', 'Not joined');
        showBanner(res?.error || 'Could not join the chat', 'error');
        return;
      }
      joined = true;
      setConn('online', 'Connected');
      banner.hidden = true;
      renderPresence(res);
      chat.onJoined();
    });
  }
  socket.on('connect', join);
  socket.on('disconnect', (reason) => {
    joined = false;
    chat.onDisconnected();
    clearTyping();
    setConn('reconnecting', 'Reconnecting…');
    if (reason !== 'io client disconnect') {
      showBanner('Connection lost — reconnecting. Messages you send will be delivered once back online.');
    }
  });
  socket.io.on('reconnect_attempt', (n) => setConn('reconnecting', `Reconnecting… (${n})`));
  socket.on('connect_error', (err) => {
    setConn(navigator.onLine === false ? 'offline' : 'reconnecting', navigator.onLine === false ? 'Offline' : 'Reconnecting…');
    if (!chat.loaded) chat.setHistoryStatus('Connecting to the server…');
    if (/not allowed|Too many/i.test(err?.message || '')) showBanner(`Connection refused: ${err.message}`, 'error');
  });
  window.addEventListener('offline', () => { setConn('offline', 'Offline'); showBanner('You are offline. Waiting for the network…'); });

  socket.on('message:new', (m) => chat.receive(m));
  socket.on('message:batch', (list) => { if (Array.isArray(list)) for (const m of list) chat.receive(m); });
  socket.on('message:deleted', ({ id }) => chat.removeMessage(id));
  socket.on('presence', renderPresence);
  socket.on('user:joined', (u) => chat.addSystem(`${u.name} joined`));
  socket.on('user:left', (u) => chat.addSystem(`${u.name} left`));
  socket.on('user:renamed', (u) => chat.addSystem(`${u.oldName} is now ${u.name}`));
  socket.on('typing', onTyping);

  // ----- Presence -----
  function renderPresence({ users = [], count = 0 } = {}) {
    $('online-count').textContent = `${count} online`;
    $('sidebar-count').textContent = String(count);
    $('user-list').replaceChildren(...users.map((u) => h('li', {},
      h('span', { className: `avatar ${avatarClass(u.clientId)}`, text: initials(u.name), attrs: { 'aria-hidden': 'true' } }),
      h('span', { className: 'uname', text: u.name }),
      u.clientId === me.clientId ? h('span', { className: 'you', text: '(you)' }) : null,
      h('span', { className: 'online-dot', attrs: { 'aria-label': 'online' } }))));
  }

  // ----- Typing indicators -----
  const typers = new Map();
  function renderTyping() {
    const names = [...typers.values()].map((t) => t.name);
    $('typing').textContent = names.length === 0 ? ''
      : names.length === 1 ? `${names[0]} is typing…`
        : names.length === 2 ? `${names[0]} and ${names[1]} are typing…`
          : `${names.length} people are typing…`;
  }
  function onTyping({ clientId: id, name, typing }) {
    if (id === me.clientId) return;
    clearTimeout(typers.get(id)?.timer);
    if (typing) typers.set(id, { name, timer: setTimeout(() => { typers.delete(id); renderTyping(); }, 4500) });
    else typers.delete(id);
    renderTyping();
  }
  function clearTyping() {
    for (const t of typers.values()) clearTimeout(t.timer);
    typers.clear();
    renderTyping();
  }
  let typingActive = false;
  let lastTypingEmit = 0;
  let typingStop = null;
  function noteTyping() {
    if (!joined) return;
    const now = Date.now();
    if (!typingActive || now - lastTypingEmit > 2500) {
      socket.emit('typing', { typing: true });
      typingActive = true;
      lastTypingEmit = now;
    }
    clearTimeout(typingStop);
    typingStop = setTimeout(stopTyping, 3000);
  }
  function stopTyping() {
    clearTimeout(typingStop);
    if (typingActive && joined) socket.emit('typing', { typing: false });
    typingActive = false;
  }

  // ----- Composer -----
  const errEl = $('composer-error');
  function composerError(text) {
    errEl.textContent = text || '';
    errEl.hidden = !text;
  }
  function autosize() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  }
  function updateSendState() {
    sendBtn.disabled = !input.value.trim() && !uploads.validCount();
  }
  input.addEventListener('input', () => {
    autosize();
    updateSendState();
    composerError('');
    if (input.value.trim()) noteTyping();
    else stopTyping();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      $('composer').requestSubmit();
    } else if (e.key === 'Escape' && chat.replyTarget) {
      chat.clearReply();
    }
  });
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (Array.from(text).length > 5000) return composerError('Message is too long (max 5,000 characters).');
    if (uploads.hasQueued()) {
      if (!uploads.validCount()) return composerError('Remove the files that cannot be sent first.');
      uploads.sendQueued(text, chat.takeReply());
    } else if (text) {
      if (chat.pending.size >= MAX_UNSENT) return composerError('Too many unsent messages. Wait for the connection to recover.');
      chat.sendText(text);
    } else {
      return;
    }
    input.value = '';
    autosize();
    stopTyping();
    updateSendState();
    composerError('');
    input.focus();
  });
  updateSendState();

  // ----- Emoji picker -----
  const EMOJI = '😀 😂 😊 😍 🤔 😎 😅 😭 😮 😴 🙃 😇 👍 👎 👏 🙌 🙏 💪 👋 🤝 ❤️ 🔥 ✨ 🎉 💯 ✅ ❌ ⚡ 🚀 💡 📌 📎 👀 🧠 ☕ 🍕 🎯 🐛 🛠️ 📈'.split(' ');
  const emojiBtn = $('emoji-btn');
  const emojiPanel = $('emoji-panel');
  function toggleEmoji(open = emojiPanel.hidden) {
    if (open && !emojiPanel.childElementCount) {
      emojiPanel.append(...EMOJI.map((em) => h('button', {
        text: em, attrs: { type: 'button', 'aria-label': `Insert ${em}` },
        on: { click: () => insertEmoji(em) },
      })));
    }
    emojiPanel.hidden = !open;
    emojiBtn.setAttribute('aria-expanded', String(open));
    if (open) emojiPanel.firstElementChild.focus();
  }
  function insertEmoji(em) {
    const { selectionStart: s = input.value.length, selectionEnd: e = input.value.length } = input;
    input.setRangeText(em, s, e, 'end');
    input.dispatchEvent(new Event('input'));
    input.focus();
  }
  emojiBtn.addEventListener('click', () => toggleEmoji());
  emojiPanel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { toggleEmoji(false); emojiBtn.focus(); }
  });
  document.addEventListener('click', (e) => {
    if (!emojiPanel.hidden && !emojiPanel.contains(e.target) && !emojiBtn.contains(e.target)) toggleEmoji(false);
  });

  // ----- Mobile participants panel -----
  const sidebar = $('sidebar');
  const scrim = $('scrim');
  const openBtn = $('open-sidebar');
  function setSidebar(open) {
    sidebar.classList.toggle('open', open);
    scrim.hidden = !open;
    openBtn.setAttribute('aria-expanded', String(open));
    (open ? $('close-sidebar') : openBtn).focus();
  }
  openBtn.addEventListener('click', () => setSidebar(true));
  $('close-sidebar').addEventListener('click', () => setSidebar(false));
  scrim.addEventListener('click', () => setSidebar(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sidebar.classList.contains('open')) setSidebar(false);
  });

  // ----- Rename -----
  const dlg = $('rename-dialog');
  const renameInput = $('rename-input');
  $('rename-btn').addEventListener('click', () => {
    renameInput.value = me.name;
    $('rename-error').textContent = '';
    dlg.showModal();
    renameInput.select();
  });
  $('rename-cancel').addEventListener('click', () => dlg.close());
  $('rename-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const r = cleanName(renameInput.value);
    if (r.error) { $('rename-error').textContent = r.error; return; }
    const apply = () => {
      me.name = r.name;
      storage.set('chat.name', r.name);
      renderMe();
      dlg.close();
    };
    if (!joined) return apply(); // used on next join
    socket.timeout(5000).emit('user:rename', { name: r.name }, (err, res) => {
      if (err) $('rename-error').textContent = 'Server did not respond. Try again.';
      else if (!res.ok) $('rename-error').textContent = res.error;
      else apply();
    });
  });

  input.focus();
}

function renderMe() {
  $('me-name').textContent = me.name;
  const av = $('me-avatar');
  av.textContent = initials(me.name);
  av.className = `avatar ${avatarClass(me.clientId)}`;
}
