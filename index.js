const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const express = require('express');
const webpush = require('web-push');
const { Store } = require('./storage');
const {
  SESSION_COOKIE,
  normalizeUsername,
  isValidUsername,
  hashPassword,
  verifyPassword,
  createToken,
  parseCookies,
  setSessionCookie,
  clearSessionCookie,
  sanitizeUser,
  checkLoginRateLimit,
  recordFailedLogin,
  clearLoginFailures
} = require('./auth');
const {
  isValidQuestionId,
  validateEditPayload,
  isIdenticalToBase
} = require('./questions');

// Tải file .env nếu tồn tại (không cần thêm thư viện dotenv)
function loadDotEnv() {
  const fs = require('node:fs');
  const envPath = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadDotEnv();

// =========================================================================
// TẠO ICON PNG THUẦN NODE CHO PWA & THÔNG BÁO ĐẨY ANDROID
// =========================================================================
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function buildAppIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const bg = [43, 29, 22, 255];      // #2B1D16 (Nâu đậm)
  const fg = [244, 236, 225, 255];   // #F4ECE1 (Kem sáng)
  const pad = Math.round(size * 0.14);
  const border = Math.max(4, Math.round(size * 0.055));

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      let col = bg;
      const inOuter = x >= pad && x < size - pad && y >= pad && y < size - pad;
      const inInner = x >= pad + border && x < size - pad - border && y >= pad + border && y < size - pad - border;
      // Vẽ khung vuông tối giản + dấu tích ở giữa
      if (inOuter && !inInner) {
        col = fg;
      } else if (inInner) {
        const nx = (x - size / 2) / (size * 0.24);
        const ny = (y - size / 2) / (size * 0.24);
        // Dấu tích (✓): nhánh trái từ (-0.75, 0.05) -> (-0.15, 0.65), nhánh phải -> (0.85, -0.55)
        const d1 = Math.abs((ny - 0.05) - (nx + 0.75));
        const inSeg1 = nx >= -0.78 && nx <= -0.10 && d1 < 0.22;
        const d2 = Math.abs((ny - 0.65) + 1.2 * (nx + 0.15));
        const inSeg2 = nx >= -0.18 && nx <= 0.85 && d2 < 0.24;
        if (inSeg1 || inSeg2) col = fg;
      }
      const p = rowStart + 1 + x * 4;
      raw[p] = col[0];
      raw[p + 1] = col[1];
      raw[p + 2] = col[2];
      raw[p + 3] = col[3];
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

const ICON_192_PNG = buildAppIconPng(192);
const ICON_512_PNG = buildAppIconPng(512);

const SERVICE_WORKER_JS = `/* Service Worker cho PWA & Web Push Notifications */
self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  // Chỉ xử lý request GET cùng nguồn, không cache API/SSE
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  event.respondWith(fetch(event.request));
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Triết học 370 • Thông báo mới',
    body: 'Bạn có thông báo mới từ hệ thống.',
    url: '/?open=requests',
    tag: 'th370-notify'
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch {
      payload.body = event.data.text();
    }
  }
  const options = {
    body: payload.body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: payload.tag || 'th370-notify',
    renotify: true,
    vibrate: [200, 100, 200],
    data: { url: payload.url || '/?open=requests' }
  };
  event.waitUntil(self.registration.showNotification(payload.title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetPath = (event.notification.data && event.notification.data.url) || '/?open=requests';
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil((async () => {
    const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of allClients) {
      if (client.url.startsWith(self.location.origin) && 'focus' in client) {
        await client.focus();
        if ('navigate' in client) {
          try { await client.navigate(targetUrl); } catch {}
        }
        client.postMessage({ type: 'OPEN_REQUESTS' });
        return;
      }
    }
    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl);
    }
  })());
});
`;

async function createServer() {
  const store = new Store();
  await store.init();

  // Cấu hình cặp khóa VAPID cho Web Push (tự sinh & lưu vào DB nếu chưa có)
  let vapidPublicKey = process.env.VAPID_PUBLIC_KEY || '';
  let vapidPrivateKey = process.env.VAPID_PRIVATE_KEY || '';
  if (!vapidPublicKey || !vapidPrivateKey) {
    if (!store.data.vapidKeys) {
      store.data.vapidKeys = webpush.generateVAPIDKeys();
      await store.persist();
    }
    vapidPublicKey = store.data.vapidKeys.publicKey;
    vapidPrivateKey = store.data.vapidKeys.privateKey;
  }
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@triethoc370.local',
    vapidPublicKey,
    vapidPrivateKey
  );

  const requestAccessAttempts = new Map();
  const MAX_ACCESS_REQ_ATTEMPTS = 5;
  const ACCESS_REQ_WINDOW_MS = 15 * 60 * 1000;

  async function sendPushToAdmins(payload) {
    const activeAdminIds = new Set(
      store.data.users.filter((u) => u.role === 'admin' && u.active).map((u) => u.id)
    );
    const targets = store.data.pushSubscriptions.filter((sub) => activeAdminIds.has(sub.userId));
    if (targets.length === 0) {
      return { sent: 0, removed: 0, total: 0, lastError: null };
    }

    const bodyStr = JSON.stringify(payload);
    const expiredEndpoints = new Set();
    let sent = 0;
    let lastError = null;

    await Promise.all(
      targets.map(async (sub) => {
        try {
          await webpush.sendNotification(
            { endpoint: sub.endpoint, keys: sub.keys },
            bodyStr,
            { TTL: 86400, urgency: 'high' }
          );
          sent += 1;
        } catch (err) {
          const code = err && err.statusCode;
          if (code === 404 || code === 410) {
            expiredEndpoints.add(sub.endpoint);
          } else {
            lastError = err && err.message ? err.message : String(err);
            console.error('[Push] Lỗi gửi thông báo:', code, lastError);
          }
        }
      })
    );

    if (expiredEndpoints.size > 0) {
      await store.enqueue(async () => {
        store.data.pushSubscriptions = store.data.pushSubscriptions.filter(
          (sub) => !expiredEndpoints.has(sub.endpoint)
        );
        await store.persist();
      });
    }

    return {
      sent,
      removed: expiredEndpoints.size,
      total: targets.length,
      lastError
    };
  }

  const app = express();
  if (process.env.TRUST_PROXY !== 'false') {
    app.set('trust proxy', 1);
  }

  // Các header bảo mật cơ bản
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '512kb' }));

  // =========================================================================
  // HUB ĐỒNG BỘ THỜI GIAN THỰC (SERVER-SENT EVENTS - SSE)
  // =========================================================================
  const sseClients = new Set();

  function sendSseEvent(res, eventName, payload) {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      sseClients.delete(res);
    }
  }

  function broadcast(eventName, payload) {
    for (const client of sseClients) {
      sendSseEvent(client, eventName, payload);
    }
  }

  function broadcastOnlineCount() {
    broadcast('online', { onlineCount: sseClients.size });
  }

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25000);
  heartbeatTimer.unref();

  // =========================================================================
  // MIDDLEWARE XÁC THỰC & PHÂN QUYỀN
  // =========================================================================
  app.use((req, res, next) => {
    const cookies = parseCookies(req);
    const token = cookies[SESSION_COOKIE] || null;
    req.sessionToken = token;
    req.user = token ? store.getSessionUser(token) : null;
    next();
  });

  function requireAuth(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'Vui lòng đăng nhập để thực hiện thao tác này.' });
    }
    next();
  }

  function requireEditor(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'Vui lòng đăng nhập bằng tài khoản được cấp quyền.' });
    }
    if (!['admin', 'editor'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Tài khoản của bạn không có quyền chỉnh sửa.' });
    }
    next();
  }

  function requireAdmin(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'Vui lòng đăng nhập bằng tài khoản Quản trị viên.' });
    }
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ tài khoản Admin mới có quyền thực hiện thao tác này.' });
    }
    next();
  }

  // =========================================================================
  // TÀI NGUYÊN PWA: MANIFEST, SERVICE WORKER, ICON PNG
  // =========================================================================
  app.get('/icon-192.png', (req, res) => {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(ICON_192_PNG);
  });

  app.get('/icon-512.png', (req, res) => {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(ICON_512_PNG);
  });

  app.get('/manifest.json', (req, res) => {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.json({
      id: '/',
      name: 'Triết học Mác - Lênin • 370 Câu',
      short_name: 'Triết học 370',
      description: 'Ôn tập, thi thử và đồng bộ đáp án 370 câu Triết học Mác - Lênin theo thời gian thực',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait-primary',
      background_color: '#F4ECE1',
      theme_color: '#2B1D16',
      icons: [
        { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
      ]
    });
  });

  app.get('/sw.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Service-Worker-Allowed', '/');
    res.send(SERVICE_WORKER_JS);
  });

  // =========================================================================
  // API CÔNG KHAI (XEM & ĐỒNG BỘ LIVE)
  // =========================================================================
  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      storage: store.mode,
      version: store.data.version,
      onlineCount: sseClients.size
    });
  });

  app.get('/api/state', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const payload = {
      version: store.data.version,
      updatedAt: store.data.updatedAt,
      edits: store.data.edits,
      onlineCount: sseClients.size,
      user: sanitizeUser(req.user)
    };
    if (req.user && req.user.role === 'admin') {
      payload.pendingRequestsCount = store.data.accessRequests.length;
    }
    res.json(payload);
  });

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    sseClients.add(res);
    sendSseEvent(res, 'connected', {
      version: store.data.version,
      updatedAt: store.data.updatedAt,
      onlineCount: sseClients.size
    });
    broadcastOnlineCount();

    req.on('close', () => {
      sseClients.delete(res);
      broadcastOnlineCount();
    });
  });

  // =========================================================================
  // API ĐĂNG NHẬP / ĐĂNG XUẤT / ĐỔI MẬT KHẨU
  // =========================================================================
  app.post('/api/auth/login', async (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const limit = checkLoginRateLimit(ip);
    if (!limit.allowed) {
      return res.status(429).json({
        error: `Bạn đã nhập sai quá nhiều lần. Vui lòng thử lại sau ${limit.waitMin} phút.`
      });
    }

    const username = normalizeUsername(req.body && req.body.username);
    const password = typeof (req.body && req.body.password) === 'string' ? req.body.password : '';

    if (!username || !password) {
      return res.status(400).json({ error: 'Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.' });
    }

    const user = store.getUserByUsername(username);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      recordFailedLogin(ip);
      return res.status(401).json({ error: 'Tên đăng nhập hoặc mật khẩu không đúng.' });
    }

    if (!user.active) {
      return res.status(403).json({ error: 'Tài khoản này đã bị Quản trị viên tạm khóa.' });
    }

    clearLoginFailures(ip);
    const token = createToken();
    await store.createSession(user.id, token);
    setSessionCookie(req, res, token);

    return res.json({ user: sanitizeUser(user) });
  });

  app.post('/api/auth/logout', async (req, res) => {
    if (req.sessionToken) {
      await store.deleteSession(req.sessionToken);
    }
    clearSessionCookie(req, res);
    return res.json({ ok: true });
  });

  // Gửi yêu cầu đăng ký tài khoản / xin cấp quyền sửa đáp án (công khai, có giới hạn chống spam)
  app.post('/api/auth/request-access', async (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = requestAccessAttempts.get(ip);
    if (entry && now <= entry.resetAt && entry.count >= MAX_ACCESS_REQ_ATTEMPTS) {
      const waitMin = Math.ceil((entry.resetAt - now) / 60000);
      return res.status(429).json({
        error: `Bạn gửi quá nhiều yêu cầu. Vui lòng thử lại sau ${waitMin} phút.`
      });
    }

    const username = normalizeUsername(req.body && req.body.username);
    const displayName = String((req.body && req.body.displayName) || '').trim();
    const password = typeof (req.body && req.body.password) === 'string' ? req.body.password : '';
    const note = String((req.body && req.body.note) || '').trim().slice(0, 300);

    if (!isValidUsername(username)) {
      return res.status(400).json({
        error: 'Tên đăng nhập phải dài 3–32 ký tự, chỉ gồm chữ thường, số và dấu . _ -'
      });
    }
    if (!displayName || displayName.length > 60) {
      return res.status(400).json({ error: 'Tên hiển thị phải từ 1 đến 60 ký tự.' });
    }
    if (password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Mật khẩu phải từ 6 đến 128 ký tự.' });
    }
    if (store.getUserByUsername(username)) {
      return res.status(409).json({ error: `Tên đăng nhập "${username}" đã tồn tại.` });
    }
    if (store.getPendingRequestByUsername(username)) {
      return res.status(409).json({ error: `Tên đăng nhập "${username}" đang chờ Admin duyệt rồi.` });
    }
    if (store.data.accessRequests.length >= 50) {
      return res.status(429).json({ error: 'Danh sách chờ duyệt đã đầy. Hãy liên hệ trực tiếp Admin.' });
    }

    if (!entry || now > entry.resetAt) {
      requestAccessAttempts.set(ip, { count: 1, resetAt: now + ACCESS_REQ_WINDOW_MS });
    } else {
      entry.count += 1;
    }

    let createdReq = null;
    let pendingCount = 0;

    await store.enqueue(async () => {
      createdReq = {
        id: 'req_' + crypto.randomBytes(8).toString('hex'),
        username,
        displayName,
        passwordHash: hashPassword(password),
        note,
        createdAt: Date.now()
      };
      store.data.accessRequests.unshift(createdReq);
      store.addAudit({
        action: 'request_access',
        actor: username,
        actorName: displayName,
        detail: `Xin cấp quyền chỉnh sửa${note ? `: ${note}` : ''}`
      });
      await store.persist();
      pendingCount = store.data.accessRequests.length;
    });

    broadcast('access_request_update', { pendingCount });

    // Đẩy thông báo nổi về điện thoại / trình duyệt của Admin (chạy nền không chặn phản hồi)
    sendPushToAdmins({
      title: 'Yêu cầu cấp quyền mới',
      body: `${displayName} (@${username}) xin quyền sửa đáp án${note ? ': ' + note : ''}`,
      tag: `access-req-${createdReq.id}`,
      url: '/?open=requests'
    }).catch((err) => console.error('[Push] Lỗi nền:', err));

    return res.status(201).json({
      ok: true,
      message: 'Đã gửi yêu cầu tới Admin! Sau khi được duyệt, bạn có thể đăng nhập bằng tài khoản vừa đăng ký.'
    });
  });

  app.post('/api/auth/change-password', requireAuth, async (req, res) => {
    const currentPassword = typeof (req.body && req.body.currentPassword) === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof (req.body && req.body.newPassword) === 'string' ? req.body.newPassword : '';

    if (!verifyPassword(currentPassword, req.user.passwordHash)) {
      return res.status(400).json({ error: 'Mật khẩu hiện tại không đúng.' });
    }
    if (newPassword.length < 6 || newPassword.length > 128) {
      return res.status(400).json({ error: 'Mật khẩu mới phải từ 6 đến 128 ký tự.' });
    }

    let updatedUser = null;
    await store.enqueue(async () => {
      const target = store.getUserById(req.user.id);
      if (!target) return;
      target.passwordHash = hashPassword(newPassword);
      target.mustChangePassword = false;
      // Thu hồi các phiên đăng nhập khác trên thiết bị cũ
      store.revokeUserSessionsSync(target.id, req.sessionToken);
      store.addAudit({
        action: 'change_password',
        actor: target.username,
        actorName: target.displayName,
        detail: 'Tự đổi mật khẩu'
      });
      await store.persist();
      updatedUser = sanitizeUser(target);
    });

    return res.json({ ok: true, user: updatedUser });
  });

  // =========================================================================
  // API CHỈNH SỬA ĐÁP ÁN / CÂU HỎI (EDITOR + ADMIN)
  // =========================================================================
  app.put('/api/edits/:id', requireEditor, async (req, res) => {
    const id = req.params.id;
    const validated = validateEditPayload(id, req.body);
    if (validated.error) {
      return res.status(400).json({ error: validated.error });
    }

    const editVal = validated.value;
    let payload = null;

    await store.enqueue(async () => {
      const now = Date.now();
      const identical = isIdenticalToBase(id, editVal);
      if (identical) {
        delete store.data.edits[id];
      } else {
        store.data.edits[id] = {
          ...editVal,
          updatedAt: now,
          updatedBy: req.user.displayName,
          updatedByUsername: req.user.username
        };
      }
      store.data.version += 1;
      store.data.updatedAt = now;

      const optLetter = ['A', 'B', 'C', 'D'][editVal.ans] || '?';
      store.addAudit({
        action: identical ? 'revert_question' : 'edit_question',
        questionId: id,
        actor: req.user.username,
        actorName: req.user.displayName,
        detail: identical
          ? `Đưa câu ${id} về bản gốc`
          : `Đáp án ${optLetter}${editVal.err ? ' • Đánh dấu LỖI' : ''}`
      });

      await store.persist();
      payload = {
        id,
        edit: store.data.edits[id] || null,
        version: store.data.version,
        updatedAt: now,
        actorName: req.user.displayName,
        actorUsername: req.user.username
      };
    });

    broadcast('edit_update', payload);
    return res.json(payload);
  });

  app.delete('/api/edits/:id', requireEditor, async (req, res) => {
    const id = req.params.id;
    if (!isValidQuestionId(id)) {
      return res.status(400).json({ error: `Mã câu hỏi không hợp lệ: ${id}` });
    }

    let payload = null;
    await store.enqueue(async () => {
      const now = Date.now();
      delete store.data.edits[id];
      store.data.version += 1;
      store.data.updatedAt = now;
      store.addAudit({
        action: 'revert_question',
        questionId: id,
        actor: req.user.username,
        actorName: req.user.displayName,
        detail: `Hoàn tác câu ${id} về bản gốc`
      });
      await store.persist();
      payload = {
        id,
        edit: null,
        version: store.data.version,
        updatedAt: now,
        actorName: req.user.displayName,
        actorUsername: req.user.username
      };
    });

    broadcast('edit_update', payload);
    return res.json(payload);
  });

  app.post('/api/edits/bulk', requireEditor, async (req, res) => {
    const incoming = req.body && req.body.edits;
    const replaceAll = Boolean(req.body && req.body.replaceAll);

    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return res.status(400).json({ error: 'Dữ liệu nhập hàng loạt không hợp lệ.' });
    }

    const entries = Object.entries(incoming);
    if (entries.length > 370) {
      return res.status(400).json({ error: 'Vượt quá số lượng câu hỏi cho phép (370).' });
    }

    const sanitizedEdits = {};
    for (const [id, rawEdit] of entries) {
      const validated = validateEditPayload(id, rawEdit);
      if (validated.error) {
        return res.status(400).json({ error: `Câu ${id}: ${validated.error}` });
      }
      if (!isIdenticalToBase(id, validated.value)) {
        sanitizedEdits[id] = validated.value;
      }
    }

    let payload = null;
    await store.enqueue(async () => {
      const now = Date.now();
      const base = replaceAll ? {} : { ...store.data.edits };
      for (const [id, val] of Object.entries(sanitizedEdits)) {
        base[id] = {
          ...val,
          updatedAt: now,
          updatedBy: req.user.displayName,
          updatedByUsername: req.user.username
        };
      }
      store.data.edits = base;
      store.data.version += 1;
      store.data.updatedAt = now;
      store.addAudit({
        action: 'bulk_import',
        actor: req.user.username,
        actorName: req.user.displayName,
        detail: `Đồng bộ hàng loạt ${Object.keys(sanitizedEdits).length} câu hỏi`
      });
      await store.persist();
      payload = {
        edits: store.data.edits,
        version: store.data.version,
        updatedAt: now,
        actorName: req.user.displayName,
        count: Object.keys(sanitizedEdits).length
      };
    });

    broadcast('edits_full', payload);
    return res.json(payload);
  });

  // =========================================================================
  // API QUẢN TRỊ VIÊN (ADMIN ONLY)
  // =========================================================================
  app.delete('/api/edits', requireAdmin, async (req, res) => {
    let payload = null;
    await store.enqueue(async () => {
      const now = Date.now();
      store.data.edits = {};
      store.data.version += 1;
      store.data.updatedAt = now;
      store.addAudit({
        action: 'reset_all_edits',
        actor: req.user.username,
        actorName: req.user.displayName,
        detail: 'Khôi phục toàn bộ 370 câu về mặc định'
      });
      await store.persist();
      payload = {
        edits: {},
        version: store.data.version,
        updatedAt: now,
        actorName: req.user.displayName,
        reset: true
      };
    });

    broadcast('edits_full', payload);
    return res.json(payload);
  });

  app.get('/api/admin/users', requireAdmin, (req, res) => {
    res.json({
      users: store.data.users.map(sanitizeUser)
    });
  });

  app.post('/api/admin/users', requireAdmin, async (req, res) => {
    const username = normalizeUsername(req.body && req.body.username);
    const displayName = String((req.body && req.body.displayName) || '').trim();
    const password = typeof (req.body && req.body.password) === 'string' ? req.body.password : '';
    const role = req.body && req.body.role === 'admin' ? 'admin' : 'editor';

    if (!isValidUsername(username)) {
      return res.status(400).json({
        error: 'Tên đăng nhập phải dài 3–32 ký tự, chỉ gồm chữ thường, số và dấu . _ -'
      });
    }
    if (!displayName || displayName.length > 60) {
      return res.status(400).json({ error: 'Tên hiển thị phải từ 1 đến 60 ký tự.' });
    }
    if (password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Mật khẩu phải từ 6 đến 128 ký tự.' });
    }
    if (store.getUserByUsername(username)) {
      return res.status(409).json({ error: `Tên đăng nhập "${username}" đã tồn tại.` });
    }

    let created = null;
    await store.enqueue(async () => {
      const newUser = {
        id: 'u_' + crypto.randomBytes(8).toString('hex'),
        username,
        displayName,
        role,
        active: true,
        mustChangePassword: false,
        passwordHash: hashPassword(password),
        createdAt: Date.now(),
        lastLoginAt: null
      };
      store.data.users.push(newUser);
      store.addAudit({
        action: 'create_user',
        actor: req.user.username,
        actorName: req.user.displayName,
        detail: `Cấp tài khoản @${username} (${role === 'admin' ? 'Admin' : 'Biên tập viên'})`
      });
      await store.persist();
      created = sanitizeUser(newUser);
    });

    return res.status(201).json({ user: created });
  });

  app.patch('/api/admin/users/:id', requireAdmin, async (req, res) => {
    const targetId = req.params.id;
    const target = store.getUserById(targetId);
    if (!target) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
    }

    const body = req.body || {};
    const isSelf = target.id === req.user.id;

    if (body.active === false && isSelf) {
      return res.status(400).json({ error: 'Không thể tự khóa tài khoản đang đăng nhập.' });
    }
    if (body.role === 'editor' && isSelf) {
      return res.status(400).json({ error: 'Không thể tự hạ quyền Admin của chính mình.' });
    }

    const activeAdmins = store.data.users.filter((u) => u.role === 'admin' && u.active);
    if (
      target.role === 'admin' &&
      target.active &&
      activeAdmins.length <= 1 &&
      (body.active === false || body.role === 'editor')
    ) {
      return res.status(400).json({ error: 'Hệ thống phải có ít nhất 1 tài khoản Admin đang hoạt động.' });
    }

    if (body.displayName !== undefined) {
      const dn = String(body.displayName).trim();
      if (!dn || dn.length > 60) {
        return res.status(400).json({ error: 'Tên hiển thị phải từ 1 đến 60 ký tự.' });
      }
    }

    if (body.password !== undefined && body.password !== '') {
      if (typeof body.password !== 'string' || body.password.length < 6 || body.password.length > 128) {
        return res.status(400).json({ error: 'Mật khẩu mới phải từ 6 đến 128 ký tự.' });
      }
    }

    let updated = null;
    await store.enqueue(async () => {
      const u = store.getUserById(targetId);
      if (!u) return;
      const notes = [];

      if (body.displayName !== undefined) {
        u.displayName = String(body.displayName).trim();
        notes.push('đổi tên');
      }
      if (body.role === 'admin' || body.role === 'editor') {
        if (u.role !== body.role) {
          u.role = body.role;
          notes.push(`quyền -> ${body.role}`);
        }
      }
      if (typeof body.active === 'boolean' && u.active !== body.active) {
        u.active = body.active;
        notes.push(body.active ? 'mở khóa' : 'tạm khóa');
        if (!body.active) {
          store.revokeUserSessionsSync(u.id);
        }
      }
      if (typeof body.password === 'string' && body.password.length >= 6) {
        u.passwordHash = hashPassword(body.password);
        u.mustChangePassword = false;
        notes.push('đặt lại mật khẩu');
        store.revokeUserSessionsSync(u.id, isSelf ? req.sessionToken : null);
      }

      if (notes.length > 0) {
        store.addAudit({
          action: 'update_user',
          actor: req.user.username,
          actorName: req.user.displayName,
          detail: `Cập nhật @${u.username}: ${notes.join(', ')}`
        });
      }
      await store.persist();
      updated = sanitizeUser(u);
    });

    return res.json({ user: updated });
  });

  app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
    const targetId = req.params.id;
    const target = store.getUserById(targetId);
    if (!target) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
    }
    if (target.id === req.user.id) {
      return res.status(400).json({ error: 'Không thể tự xóa tài khoản đang đăng nhập.' });
    }

    await store.enqueue(async () => {
      const idx = store.data.users.findIndex((u) => u.id === targetId);
      if (idx === -1) return;
      const [removed] = store.data.users.splice(idx, 1);
      store.revokeUserSessionsSync(removed.id);
      store.addAudit({
        action: 'delete_user',
        actor: req.user.username,
        actorName: req.user.displayName,
        detail: `Xóa tài khoản @${removed.username}`
      });
      await store.persist();
    });

    return res.json({ ok: true });
  });

  app.get('/api/admin/audit', requireAdmin, (req, res) => {
    res.json({ audit: store.data.audit.slice(0, 80) });
  });

  // =========================================================================
  // API DUYỆT YÊU CẦU CẤP QUYỀN & ĐĂNG KÝ THÔNG BÁO ĐẨY (ADMIN ONLY)
  // =========================================================================
  app.get('/api/admin/requests', requireAdmin, (req, res) => {
    const requests = store.data.accessRequests.map((r) => ({
      id: r.id,
      username: r.username,
      displayName: r.displayName,
      note: r.note || '',
      createdAt: r.createdAt
    }));
    res.json({ requests, pendingCount: requests.length });
  });

  app.post('/api/admin/requests/:id/approve', requireAdmin, async (req, res) => {
    const reqId = req.params.id;
    const accessReq = store.getAccessRequestById(reqId);
    if (!accessReq) {
      return res.status(404).json({ error: 'Không tìm thấy yêu cầu này (có thể đã được xử lý).' });
    }
    if (store.getUserByUsername(accessReq.username)) {
      await store.enqueue(async () => {
        store.data.accessRequests = store.data.accessRequests.filter((r) => r.id !== reqId);
        await store.persist();
      });
      return res.status(409).json({ error: `Tên đăng nhập "${accessReq.username}" đã tồn tại.` });
    }

    const role = req.body && req.body.role === 'admin' ? 'admin' : 'editor';
    let createdUser = null;
    let pendingCount = 0;

    await store.enqueue(async () => {
      const r = store.getAccessRequestById(reqId);
      if (!r) return;
      const newUser = {
        id: 'u_' + crypto.randomBytes(8).toString('hex'),
        username: r.username,
        displayName: r.displayName,
        role,
        active: true,
        mustChangePassword: false,
        passwordHash: r.passwordHash,
        createdAt: Date.now(),
        lastLoginAt: null
      };
      store.data.users.push(newUser);
      store.data.accessRequests = store.data.accessRequests.filter((x) => x.id !== reqId);
      store.addAudit({
        action: 'approve_request',
        actor: req.user.username,
        actorName: req.user.displayName,
        detail: `Duyệt yêu cầu @${r.username} (${role === 'admin' ? 'Admin' : 'Biên tập viên'})`
      });
      await store.persist();
      createdUser = sanitizeUser(newUser);
      pendingCount = store.data.accessRequests.length;
    });

    broadcast('access_request_update', { pendingCount });
    return res.json({ user: createdUser, pendingCount });
  });

  app.delete('/api/admin/requests/:id', requireAdmin, async (req, res) => {
    const reqId = req.params.id;
    const accessReq = store.getAccessRequestById(reqId);
    if (!accessReq) {
      return res.status(404).json({ error: 'Không tìm thấy yêu cầu này.' });
    }

    let pendingCount = 0;
    await store.enqueue(async () => {
      const r = store.getAccessRequestById(reqId);
      if (!r) return;
      store.data.accessRequests = store.data.accessRequests.filter((x) => x.id !== reqId);
      store.addAudit({
        action: 'reject_request',
        actor: req.user.username,
        actorName: req.user.displayName,
        detail: `Từ chối yêu cầu @${r.username}`
      });
      await store.persist();
      pendingCount = store.data.accessRequests.length;
    });

    broadcast('access_request_update', { pendingCount });
    return res.json({ ok: true, pendingCount });
  });

  app.get('/api/admin/push/vapid-public-key', requireAdmin, (req, res) => {
    const myCount = store.data.pushSubscriptions.filter((s) => s.userId === req.user.id).length;
    res.json({
      publicKey: vapidPublicKey,
      mySubscriptionCount: myCount
    });
  });

  app.post('/api/admin/push/subscribe', requireAdmin, async (req, res) => {
    const sub = req.body && req.body.subscription;
    const deviceLabel = String((req.body && req.body.deviceLabel) || '').trim().slice(0, 120);

    if (
      !sub ||
      typeof sub.endpoint !== 'string' ||
      !sub.endpoint.startsWith('https://') ||
      sub.endpoint.length > 2000 ||
      !sub.keys ||
      typeof sub.keys.p256dh !== 'string' ||
      typeof sub.keys.auth !== 'string'
    ) {
      return res.status(400).json({ error: 'Dữ liệu đăng ký thông báo đẩy không hợp lệ.' });
    }

    await store.enqueue(async () => {
      const now = Date.now();
      const idx = store.data.pushSubscriptions.findIndex((s) => s.endpoint === sub.endpoint);
      const record = {
        id: idx >= 0 ? store.data.pushSubscriptions[idx].id : ('ps_' + crypto.randomBytes(6).toString('hex')),
        userId: req.user.id,
        endpoint: sub.endpoint,
        keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
        deviceLabel: deviceLabel || 'Thiết bị Admin',
        createdAt: now
      };
      if (idx >= 0) {
        store.data.pushSubscriptions[idx] = record;
      } else {
        store.data.pushSubscriptions.unshift(record);
        if (store.data.pushSubscriptions.length > 30) {
          store.data.pushSubscriptions.length = 30;
        }
      }
      await store.persist();
    });

    const myCount = store.data.pushSubscriptions.filter((s) => s.userId === req.user.id).length;
    return res.json({ ok: true, mySubscriptionCount: myCount });
  });

  app.post('/api/admin/push/unsubscribe', requireAdmin, async (req, res) => {
    const endpoint = req.body && req.body.endpoint;
    if (typeof endpoint !== 'string' || !endpoint) {
      return res.status(400).json({ error: 'Thiếu endpoint cần hủy đăng ký.' });
    }

    await store.enqueue(async () => {
      store.data.pushSubscriptions = store.data.pushSubscriptions.filter(
        (s) => !(s.endpoint === endpoint && s.userId === req.user.id)
      );
      await store.persist();
    });

    return res.json({ ok: true });
  });

  app.post('/api/admin/push/test', requireAdmin, async (req, res) => {
    const result = await sendPushToAdmins({
      title: 'Kiểm tra thông báo nổi (Triết học 370)',
      body: 'Nếu bạn thấy tin nhắn này trên thanh thông báo điện thoại, hệ thống đã sẵn sàng!',
      tag: 'test-' + Date.now(),
      url: '/?open=requests'
    });
    return res.json(result);
  });

  // =========================================================================
  // PHỤC VỤ GIAO DIỆN WEB TĨNH
  // =========================================================================
  const publicDir = path.join(__dirname, '..', 'public');
  app.use(express.static(publicDir, { extensions: ['html'] }));

  app.get('*', (req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  return { app, store, heartbeatTimer };
}

function getLanUrls(port) {
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        urls.push(`http://${iface.address}:${port}`);
      }
    }
  }
  return urls;
}

async function start() {
  const port = Number(process.env.PORT) || 3000;
  const { app, store, heartbeatTimer } = await createServer();

  const server = app.listen(port, '0.0.0.0', () => {
    console.log('');
    console.log('===============================================================');
    console.log('  TRIẾT HỌC MÁC - LÊNIN • 370 CÂU (ĐỒNG BỘ ĐA THIẾT BỊ)');
    console.log('===============================================================');
    console.log(`  Lưu trữ : ${store.mode === 'postgres' ? 'PostgreSQL (DATABASE_URL)' : store.filePath}`);
    console.log(`  Máy tính: http://localhost:${port}`);
    const lanUrls = getLanUrls(port);
    for (const url of lanUrls) {
      console.log(`  Điện thoại (cùng Wi-Fi): ${url}`);
    }
    console.log('===============================================================');
    console.log('');
  });

  const shutdown = async () => {
    clearInterval(heartbeatTimer);
    server.close(async () => {
      await store.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  start().catch((err) => {
    console.error('Lỗi khởi động máy chủ:', err);
    process.exit(1);
  });
}

module.exports = { createServer };
