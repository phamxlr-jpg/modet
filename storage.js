const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { hashPassword, normalizeUsername, SESSION_TTL_MS } = require('./auth');

const DEFAULT_ADMIN_USER = normalizeUsername(process.env.ADMIN_USERNAME || 'admin');
const DEFAULT_ADMIN_PASS = process.env.ADMIN_PASSWORD || 'admin123';
const DEFAULT_ADMIN_NAME = (process.env.ADMIN_DISPLAY_NAME || 'Quản trị viên').trim();

class Store {
  constructor() {
    this.pgPool = null;
    this.dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
    this.filePath = path.join(this.dataDir, 'store.json');
    this.mode = process.env.DATABASE_URL ? 'postgres' : 'json';
    this.writeChain = Promise.resolve();
    this.data = this.createEmptyState();
  }

  createEmptyState() {
    return {
      version: 1,
      updatedAt: Date.now(),
      edits: {},
      users: [],
      accessRequests: [],
      pushSubscriptions: [],
      vapidKeys: null,
      sessions: {},
      audit: []
    };
  }

  async init() {
    if (this.mode === 'postgres') {
      const { Pool } = require('pg');
      const useSsl = !String(process.env.DATABASE_URL).includes('sslmode=disable');
      this.pgPool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: useSsl ? { rejectUnauthorized: false } : false
      });
      await this.pgPool.query(`
        CREATE TABLE IF NOT EXISTS triet_hoc_store (
          key TEXT PRIMARY KEY,
          payload JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      const res = await this.pgPool.query(
        'SELECT payload FROM triet_hoc_store WHERE key = $1',
        ['main']
      );
      if (res.rows.length > 0 && res.rows[0].payload) {
        this.data = this.mergeDefaults(res.rows[0].payload);
      }
    } else {
      fs.mkdirSync(this.dataDir, { recursive: true });
      if (fs.existsSync(this.filePath)) {
        try {
          const raw = fs.readFileSync(this.filePath, 'utf8');
          this.data = this.mergeDefaults(JSON.parse(raw));
        } catch (err) {
          console.error('[Store] Không thể đọc store.json, khởi tạo dữ liệu mới:', err.message);
          this.data = this.createEmptyState();
        }
      }
    }

    this.pruneExpiredSessions();

    // Khởi tạo tài khoản Admin mặc định nếu chưa có tài khoản nào
    if (!Array.isArray(this.data.users) || this.data.users.length === 0) {
      const adminUser = {
        id: 'u_' + crypto.randomBytes(8).toString('hex'),
        username: DEFAULT_ADMIN_USER || 'admin',
        displayName: DEFAULT_ADMIN_NAME || 'Quản trị viên',
        role: 'admin',
        active: true,
        mustChangePassword: !process.env.ADMIN_PASSWORD || DEFAULT_ADMIN_PASS === 'admin123',
        passwordHash: hashPassword(DEFAULT_ADMIN_PASS),
        createdAt: Date.now(),
        lastLoginAt: null
      };
      this.data.users = [adminUser];
      await this.persist();
      console.log(`[Auth] Đã tạo tài khoản Admin khởi tạo: username="${adminUser.username}"`);
      if (!process.env.ADMIN_PASSWORD) {
        console.log('[Auth] Lưu ý: Đang dùng mật khẩu mặc định "admin123". Hãy đổi mật khẩu ngay sau khi đăng nhập!');
      }
    }
  }

  mergeDefaults(loaded) {
    const empty = this.createEmptyState();
    return {
      version: typeof loaded.version === 'number' ? loaded.version : empty.version,
      updatedAt: typeof loaded.updatedAt === 'number' ? loaded.updatedAt : empty.updatedAt,
      edits: loaded.edits && typeof loaded.edits === 'object' ? loaded.edits : {},
      users: Array.isArray(loaded.users) ? loaded.users : [],
      accessRequests: Array.isArray(loaded.accessRequests) ? loaded.accessRequests : [],
      pushSubscriptions: Array.isArray(loaded.pushSubscriptions) ? loaded.pushSubscriptions : [],
      vapidKeys: loaded.vapidKeys && loaded.vapidKeys.publicKey && loaded.vapidKeys.privateKey ? loaded.vapidKeys : null,
      sessions: loaded.sessions && typeof loaded.sessions === 'object' ? loaded.sessions : {},
      audit: Array.isArray(loaded.audit) ? loaded.audit.slice(0, 150) : []
    };
  }

  pruneExpiredSessions() {
    const now = Date.now();
    for (const [token, sess] of Object.entries(this.data.sessions)) {
      if (!sess || now > sess.expiresAt) {
        delete this.data.sessions[token];
      }
    }
  }

  enqueue(fn) {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.catch(() => {});
    return run;
  }

  async persist() {
    const snapshot = JSON.stringify(this.data);
    if (this.mode === 'postgres') {
      await this.pgPool.query(
        `INSERT INTO triet_hoc_store (key, payload, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE
         SET payload = EXCLUDED.payload, updated_at = NOW()`,
        ['main', snapshot]
      );
    } else {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, snapshot, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    }
  }

  addAudit(entry) {
    this.data.audit.unshift({
      id: crypto.randomBytes(6).toString('hex'),
      at: Date.now(),
      ...entry
    });
    if (this.data.audit.length > 150) {
      this.data.audit.length = 150;
    }
  }

  getUserById(id) {
    return this.data.users.find((u) => u.id === id) || null;
  }

  getUserByUsername(username) {
    const norm = normalizeUsername(username);
    return this.data.users.find((u) => u.username === norm) || null;
  }

  getAccessRequestById(id) {
    return this.data.accessRequests.find((r) => r.id === id) || null;
  }

  getPendingRequestByUsername(username) {
    const norm = normalizeUsername(username);
    return this.data.accessRequests.find((r) => r.username === norm) || null;
  }

  getSessionUser(token) {
    if (!token) return null;
    const sess = this.data.sessions[token];
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
      delete this.data.sessions[token];
      return null;
    }
    const user = this.getUserById(sess.userId);
    if (!user || !user.active) {
      delete this.data.sessions[token];
      return null;
    }
    return user;
  }

  async createSession(userId, token) {
    return this.enqueue(async () => {
      this.pruneExpiredSessions();
      const now = Date.now();
      this.data.sessions[token] = {
        userId,
        createdAt: now,
        expiresAt: now + SESSION_TTL_MS
      };
      const user = this.getUserById(userId);
      if (user) user.lastLoginAt = now;
      await this.persist();
    });
  }

  async deleteSession(token) {
    if (!token || !this.data.sessions[token]) return;
    return this.enqueue(async () => {
      delete this.data.sessions[token];
      await this.persist();
    });
  }

  revokeUserSessionsSync(userId, keepToken = null) {
    for (const [tok, sess] of Object.entries(this.data.sessions)) {
      if (sess && sess.userId === userId && tok !== keepToken) {
        delete this.data.sessions[tok];
      }
    }
  }

  async close() {
    if (this.pgPool) {
      await this.pgPool.end();
    }
  }
}

module.exports = { Store };
