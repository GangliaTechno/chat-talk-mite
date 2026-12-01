# Team Chat — real-time chat demo

A single-room, real-time chat app built for a live technical talk. It runs as one Node.js process: Express serves the frontend and REST APIs, Socket.IO handles real-time events and SQLite (`node:sqlite`) stores the data. Messages and files persist across refreshes and server restarts.

> **Demo software for localhost or a trusted private network only.** There is no authentication or encryption, and names are not verified. Do not use it for private or sensitive conversations.

## Quick start

```bash
npm install
npm start          # http://localhost:3000 (this machine only)
npm run lan        # same as HOST=0.0.0.0 npm start: reachable from the Wi-Fi
npm run dev        # restarts automatically when files change
npm test           # integration tests (temporary databases, never touches ./data)
```

Requires Node.js 24 or newer (it uses the built-in `node:sqlite`). The only runtime dependencies are `express`, `socket.io` and `multer`.

## Joining from other laptops and phones (same Wi-Fi)

1. Start the server in LAN mode: `npm run lan` (or `HOST=0.0.0.0 PORT=3000 npm start`).
2. The terminal prints the addresses, for example:
   ```
   Local:    http://localhost:3000
   Network:  http://192.168.0.105:3000
   ```
3. On each phone or laptop connected to the **same Wi-Fi**, open the `Network` URL.
4. If it doesn't load:
   - Allow incoming connections for Node.js when the macOS firewall asks, or allow port 3000 in Windows Defender Firewall.
   - Guest and conference Wi-Fi networks often block device-to-device traffic (client isolation). If so, run a phone hotspot and join every device to it.
   - Access by a hostname that isn't this machine's (for example a custom DNS name) needs `ALLOWED_HOSTS=name`.

## Features

- **Entry:** enter a name and join. No registration. The name is remembered in `localStorage` and can be changed with "Change name". Each browser gets a random client ID, which is used only to tell your messages apart from others (it is not authentication).
- **Real-time messaging:**
  - Messages appear instantly on every device, with sender, time and date separators. Your messages sit on the right, others' on the left.
  - Header shows the online count and names (sidebar on desktop, slide-out panel on mobile) and a connection status.
  - Typing indicators expire automatically. Join, leave and rename notices appear in the chat.
  - Replies quote the original message; click a quote to jump to it.
  - Emoji picker. Links are clickable (http/https only).
  - Enter sends; Shift+Enter adds a new line.
  - A "N new messages" button appears when you have scrolled up.
- **Persistence:**
  - Every message is written to SQLite (WAL mode, `synchronous=FULL`) *before* the server acknowledges or broadcasts it.
  - Retries reuse the same client message ID, so a retry never creates a duplicate.
  - On joining, the latest 50 messages load. Older messages load page by page as you scroll up, keeping your scroll position.
  - After a reconnect, every message newer than the last one the client is known to have in sequence is fetched. Messages are deduplicated and ordered by server ID.
  - The data is append-only. Database triggers block deletes, and there is no edit or delete API.
- **Files:**
  - Add files with the attach button, drag-and-drop or by pasting from the clipboard.
  - Files are previewed before sending and show upload progress, with a Retry button if an upload fails.
  - Images show inline (lazy-loaded); click one to enlarge it.
  - Other files appear as cards with name, type and size, and a download link.
  - Uploads go over HTTP multipart (Multer streams them to disk), not over the socket.
- **Reliability:** Socket.IO tries WebSocket first and falls back to long-polling, and reconnects automatically with backoff. Messages sent while offline are queued and delivered after reconnecting.
- **UI:** light and dark themes (follows the system, with a toggle), responsive desktop and mobile layouts, a composer that stays above the mobile keyboard, visible focus rings, keyboard navigation and reduced-motion support. There are no external fonts or CDNs.

### Allowed uploads (max 25 MB each)

| Type | Extensions | Served as |
|---|---|---|
| Images | jpg, jpeg, png, webp, gif | inline preview |
| Documents | pdf, docx, xlsx, pptx, txt | download |
| Audio / video | mp3, wav, mp4, webm | download |
| Archives | zip | download (never extracted) |
| Other non-executable types | anything not blocked | `application/octet-stream` download |

Rejected: executables and scripts (exe, dll, msi, bat, cmd, ps1, sh, js, jar, apk, dmg…), HTML, SVG and XML. A file is also rejected if its content doesn't match its extension. For example, a `.png` containing HTML, or any file starting with `MZ`, `ELF`, Mach-O or `#!` bytes.

## Security measures

- The server validates every socket and HTTP payload:
  - Names: 1–40 characters; control and bidirectional-override characters are removed.
  - Messages: 1–5,000 characters.
  - IDs and cursors must match strict patterns.
- All SQL uses parameterized prepared statements.
- **Rendering:** the frontend builds the DOM with `textContent` and `createElement` only (a test checks for `innerHTML`). A strict Content Security Policy (`script-src 'self'`, no inline script) adds a second layer of defence.
- **Uploads:**
  - The server generates the filenames (128-bit random hex). Files are stored in `data/uploads/`, outside `public/`.
  - The client's filename is kept only as a sanitized display name.
  - The client's MIME type and timestamps are ignored; the type is detected from the file's leading bytes ("magic bytes").
- **Downloads:**
  - Files are served only through `/api/files/:id`, and the id must match `^[a-f0-9]{32}$`. That rules out path traversal.
  - Each response sets `X-Content-Type-Options: nosniff`, an RFC 5987 `Content-Disposition` header and `Content-Security-Policy: sandbox`.
  - Only raster images are served inline.
- **Origin policy:**
  - Requests and socket connections must use a Host header that names this machine (localhost, its IP addresses or its hostname). This blocks DNS-rebinding attacks.
  - A browser `Origin` header must match that host or be listed in `ALLOWED_ORIGINS`.
- **Rate limits (token buckets):**
  - Messages per socket and other socket events
  - Connection attempts per IP, with a cap on concurrent connections per IP
  - Uploads per IP, plus an hourly upload-bytes quota per IP
  - A total storage quota for all files
- **Logging:** the server logs never include message text or file contents.

### Known limitations (please read)

- **No authentication.** Anyone who can reach the server can join under any name. Two people can use the same name, so the name next to a message is only a claim.
- **No encryption.** Traffic is plain HTTP and WebSocket. Anyone on the same network can read it.
- **No malware scanning.** Uploaded files are checked for type but not scanned for viruses. Archives and documents (for example, Office files with macros) are delivered as-is. Treat downloads like any file from an untrusted source.
- Anyone with an attachment's link can download it; there is no per-user access control.
- Rate limits and presence are kept in memory, so they reset when the server restarts. Messages and files do not.
- Nothing is deleted automatically, so the data directory only grows until the storage quota is reached.

## Configuration (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Use `0.0.0.0` for LAN access |
| `DATA_DIR` | `./data` | SQLite database + uploads |
| `MAX_FILE_MB` | `25` | Per-file upload limit |
| `STORAGE_QUOTA_MB` | `5120` | Total attachment storage |
| `UPLOAD_QUOTA_MB_PER_HOUR` | `1024` | Upload bytes per IP per hour |
| `RATE_MSG_BURST` / `RATE_MSG_PER_SEC` | `12` / `2` | Message rate limit per socket |
| `RATE_CONN_BURST` | `30` | Connection attempts per IP (refills at 1/s) |
| `RATE_UPLOAD_BURST` | `10` | Uploads per IP (refills at 1 every 5 s) |
| `MAX_CONN_PER_IP` | `50` | Concurrent sockets per IP |
| `ALLOWED_ORIGINS` | – | Extra allowed browser origins, comma-separated |
| `ALLOWED_HOSTS` | – | Extra allowed Host names, comma-separated |

The data directory is created automatically if missing. On startup the server never resets or clears it. To start a fresh demo, point `DATA_DIR` at a new folder.

## Project layout

```
server.js            entry point: starts the server, prints the URLs, shuts down cleanly
src/app.js           builds the app: Express + Socket.IO + middleware
src/config.js        environment settings and defaults
src/database.js      SQLite setup (WAL), schema, indexes, append-only triggers
src/messages.js      message persistence, cursor pagination, GET /api/messages
src/socket.js        join, send, typing, rename and presence events
src/uploads.js       upload (Multer) and download endpoints
src/filetypes.js     file type detection from magic bytes, allow/block lists, image dimensions
src/validation.js    input validation and filename sanitizing
src/security.js      Host/Origin policy and security headers
src/ratelimit.js     token-bucket rate limiter
public/              index.html, css/styles.css, js/app.js, js/chat.js, js/uploads.js
tests/               node:test + socket.io-client integration tests
```

## API

- `GET /api/messages?limit=50`: the latest messages, oldest first, as `{ messages, hasMore }`.
- `GET /api/messages?before=<id>&limit=50`: older messages (cursor pagination).
- `GET /api/messages?after=<id>&limit=200`: newer messages, used to catch up after a reconnect.
- `POST /api/upload`: multipart form with fields `clientMsgId`, `senderId`, `senderName`, `caption`, `replyTo` and `file`.
- `GET /api/files/:id[?download=1]`: download an attachment.
- Socket events from the client: `join`, `message:send` (acknowledged after the database write), `typing`, `user:rename`.
- Socket events from the server: `message:new`, `presence`, `typing`, `user:joined`, `user:left`, `user:renamed`.
