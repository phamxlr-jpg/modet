const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const express = require('express');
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

async function createServer() {
  const store = new Store();
  await store.init();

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
    res.json({
      version: store.data.version,
      updatedAt: store.data.updatedAt,
      edits: store.data.edits,
      onlineCount: sseClients.size,
      user: sanitizeUser(req.user)
    });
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
