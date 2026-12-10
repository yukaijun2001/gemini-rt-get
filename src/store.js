import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const now = () => Date.now();

function licenseKey() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(12);
  let out = '';
  for (let i = 0; i < 12; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
    if (i === 3 || i === 7) out += '-';
  }
  return `RT-${out}`;
}

export class Store {
  constructor(dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    const dbFile = path.join(dataDir, 'app.sqlite');
    this.db = new DatabaseSync(dbFile);
    try { fs.chmodSync(dbFile, 0o600); } catch {}
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS entitlements (
        id TEXT PRIMARY KEY,
        license_key TEXT UNIQUE NOT NULL,
        remaining_uses INTEGER NOT NULL DEFAULT 0,
        reserved_uses INTEGER NOT NULL DEFAULT 0,
        total_purchased INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        entitlement_id TEXT NOT NULL,
        user_agent TEXT,
        ip TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        session_id TEXT,
        entitlement_id TEXT,
        quantity INTEGER NOT NULL,
        amount TEXT NOT NULL,
        coin TEXT NOT NULL,
        network TEXT NOT NULL,
        address TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        tx_id TEXT UNIQUE,
        note TEXT,
        paid_at INTEGER,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ip TEXT,
        user_agent TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_orders_client ON orders(client_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_orders_match ON orders(amount, status, created_at);

      CREATE TABLE IF NOT EXISTS deposits (
        tx_id TEXT PRIMARY KEY,
        coin TEXT NOT NULL,
        network TEXT NOT NULL,
        amount TEXT NOT NULL,
        status INTEGER NOT NULL,
        insert_time INTEGER NOT NULL,
        order_id TEXT,
        raw TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        detail TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_links (
        id TEXT PRIMARY KEY,
        token TEXT UNIQUE NOT NULL,
        name TEXT,
        slots INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        used_at INTEGER,
        used_client_id TEXT,
        entitlement_id TEXT,
        status TEXT NOT NULL DEFAULT 'active'
      );
    `);
    const sessionColumns = this.db.prepare('PRAGMA table_info(sessions)').all();
    if (!sessionColumns.some(column => column.name === 'expires_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN expires_at INTEGER');
    }
    // 服务重启后所有“预占”都视为失效：进行中的任务已经全部中断
    this.db.prepare('UPDATE entitlements SET reserved_uses = 0').run();
  }

  // ---------- settings ----------

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this.db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));
  }

  // ---------- entitlements ----------

  createEntitlement({ uses = 0, note = null } = {}) {
    const id = randomUUID();
    const key = licenseKey();
    const ts = now();
    this.db.prepare(`
      INSERT INTO entitlements (id, license_key, remaining_uses, reserved_uses, total_purchased, status, note, created_at, updated_at)
      VALUES (?, ?, ?, 0, ?, 'active', ?, ?, ?)
    `).run(id, key, uses, uses, note, ts, ts);
    return this.getEntitlement(id);
  }

  getEntitlement(id) {
    return this.db.prepare('SELECT * FROM entitlements WHERE id = ?').get(id) || null;
  }

  getEntitlementByKey(key) {
    return this.db.prepare('SELECT * FROM entitlements WHERE license_key = ?').get(String(key || '').trim().toUpperCase()) || null;
  }

  addUses(id, count) {
    this.db.prepare(`
      UPDATE entitlements
      SET remaining_uses = remaining_uses + ?, total_purchased = total_purchased + ?, updated_at = ?
      WHERE id = ?
    `).run(count, count, now(), id);
    return this.getEntitlement(id);
  }

  /** 原子预占次数，成功返回 true */
  reserveUses(id, count = 1) {
    const result = this.db.prepare(`
      UPDATE entitlements
      SET reserved_uses = reserved_uses + ?, updated_at = ?
      WHERE id = ? AND status = 'active' AND (remaining_uses - reserved_uses) >= ?
    `).run(count, now(), id, count);
    return result.changes > 0;
  }

  /** 任务成功：真正扣除一次（预占转消费） */
  settleUse(id, count = 1) {
    this.db.prepare(`
      UPDATE entitlements
      SET remaining_uses = MAX(0, remaining_uses - ?), reserved_uses = MAX(0, reserved_uses - ?), updated_at = ?
      WHERE id = ?
    `).run(count, count, now(), id);
  }

  /** 任务失败/取消：释放预占 */
  releaseUses(id, count = 1) {
    this.db.prepare(`
      UPDATE entitlements
      SET reserved_uses = MAX(0, reserved_uses - ?), updated_at = ?
      WHERE id = ?
    `).run(count, now(), id);
  }

  setEntitlementStatus(id, status) {
    this.db.prepare('UPDATE entitlements SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), id);
  }

  listEntitlements({ search = '', limit = 100 } = {}) {
    const like = `%${search}%`;
    return this.db.prepare(`
      SELECT * FROM entitlements
      WHERE license_key LIKE ? OR id LIKE ? OR COALESCE(note, '') LIKE ?
      ORDER BY created_at DESC LIMIT ?
    `).all(like, like, like, limit);
  }

  // ---------- sessions ----------

  createSession(id, entitlementId, { userAgent = '', ip = '', expiresAt = null } = {}) {
    const ts = now();
    this.db.prepare(`
      INSERT INTO sessions (id, entitlement_id, user_agent, ip, created_at, last_seen_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET entitlement_id = excluded.entitlement_id, last_seen_at = excluded.last_seen_at, expires_at = excluded.expires_at
    `).run(id, entitlementId, userAgent, ip, ts, ts, expiresAt);
    return this.getSession(id);
  }

  getSession(id) {
    if (!id) return null;
    const row = this.db.prepare(`
      SELECT s.*, e.license_key, e.remaining_uses, e.reserved_uses, e.total_purchased, e.status AS entitlement_status
      FROM sessions s JOIN entitlements e ON e.id = s.entitlement_id
      WHERE s.id = ?
    `).get(id);
    return row || null;
  }

  touchSession(id) {
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now(), id);
  }

  deleteSession(id) {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  // ---------- orders ----------

  createOrder(order) {
    const ts = now();
    this.db.prepare(`
      INSERT INTO orders (id, client_id, session_id, entitlement_id, quantity, amount, coin, network, address, status, expires_at, created_at, updated_at, ip, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
    `).run(
      order.id,
      order.clientId,
      order.sessionId || null,
      order.entitlementId || null,
      order.quantity,
      order.amount,
      order.coin,
      order.network,
      order.address,
      order.expiresAt,
      ts,
      ts,
      order.ip || '',
      order.userAgent || ''
    );
    return this.getOrder(order.id);
  }

  getOrder(id) {
    return this.db.prepare('SELECT * FROM orders WHERE id = ?').get(id) || null;
  }

  getOrderByTx(txId) {
    return this.db.prepare('SELECT * FROM orders WHERE tx_id = ?').get(txId) || null;
  }

  listOrdersByClient(clientId, limit = 20) {
    return this.db.prepare('SELECT * FROM orders WHERE client_id = ? ORDER BY created_at DESC LIMIT ?').all(clientId, limit);
  }

  listOrders({ status = '', limit = 100, offset = 0 } = {}) {
    if (status) {
      return this.db.prepare('SELECT * FROM orders WHERE status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?').all(status, limit, offset);
    }
    return this.db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT ? OFFSET ?').all(limit, offset);
  }

  markOrderPaid(id, { txId = null, note = null } = {}) {
    this.db.prepare(`
      UPDATE orders SET status = 'paid', tx_id = COALESCE(?, tx_id), note = COALESCE(?, note), paid_at = ?, updated_at = ?
      WHERE id = ? AND status != 'paid'
    `).run(txId, note, now(), now(), id);
    return this.getOrder(id);
  }

  deleteOrder(id) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE deposits SET order_id = NULL WHERE order_id = ?').run(id);
      const result = this.db.prepare('DELETE FROM orders WHERE id = ?').run(id);
      this.db.exec('COMMIT');
      return result.changes;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  setOrderStatus(id, status, note = null) {
    this.db.prepare('UPDATE orders SET status = ?, note = COALESCE(?, note), updated_at = ? WHERE id = ?').run(status, note, now(), id);
  }

  expireOrders() {
    return this.db.prepare(`
      UPDATE orders SET status = 'expired', updated_at = ?
      WHERE status = 'pending' AND expires_at < ?
    `).run(now(), now()).changes;
  }

  /** 按金额找最早一笔可匹配订单（允许过期 24 小时内的补单） */
  findMatchableOrder(amount, coin, network, depositTime) {
    const floor = depositTime - 24 * 3600 * 1000;
    const candidates = this.db.prepare(`
      SELECT * FROM orders
      WHERE coin = ? AND network = ?
        AND status IN ('pending', 'expired')
        AND created_at <= ? AND created_at >= ?
      ORDER BY created_at ASC
    `).all(coin, network, depositTime + 60_000, floor);
    const target = Number(amount);
    return candidates.find(order => Math.abs(Number(order.amount) - target) < 1e-6) || null;
  }

  // ---------- deposits ----------

  saveDeposit(deposit) {
    this.db.prepare(`
      INSERT INTO deposits (tx_id, coin, network, amount, status, insert_time, order_id, raw, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tx_id) DO UPDATE SET status = excluded.status, raw = excluded.raw
    `).run(
      deposit.txId,
      deposit.coin,
      deposit.network,
      deposit.amount,
      deposit.status,
      deposit.insertTime,
      deposit.orderId || null,
      JSON.stringify(deposit.raw || {}),
      now()
    );
  }

  linkDeposit(txId, orderId) {
    this.db.prepare('UPDATE deposits SET order_id = ? WHERE tx_id = ?').run(orderId, txId);
  }

  getDeposit(txId) {
    return this.db.prepare('SELECT * FROM deposits WHERE tx_id = ?').get(txId) || null;
  }

  listUnmatchedDeposits(limit = 100) {
    return this.db.prepare('SELECT * FROM deposits WHERE order_id IS NULL ORDER BY insert_time DESC LIMIT ?').all(limit);
  }

  // ---------- auth links ----------

  createAuthLink({ name = '', slots = 1, expiresAt }) {
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const ts = now();
    this.db.prepare(`
      INSERT INTO auth_links (id, token, name, slots, expires_at, created_at, status)
      VALUES (?, ?, ?, ?, ?, ?, 'active')
    `).run(id, token, name, slots, expiresAt, ts);
    return this.getAuthLink(id);
  }

  getAuthLink(id) {
    return this.db.prepare('SELECT * FROM auth_links WHERE id = ?').get(id) || null;
  }

  getAuthLinkByToken(token) {
    return this.db.prepare('SELECT * FROM auth_links WHERE token = ?').get(String(token || '')) || null;
  }

  listAuthLinks(limit = 200) {
    return this.db.prepare('SELECT * FROM auth_links ORDER BY created_at DESC LIMIT ?').all(limit);
  }

  markAuthLinkUsed(id, clientId, entitlementId) {
    this.db.prepare(`
      UPDATE auth_links SET used_at = ?, used_client_id = ?, entitlement_id = ? WHERE id = ?
    `).run(now(), clientId, entitlementId, id);
  }

  deleteAuthLink(id) {
    this.db.prepare("UPDATE auth_links SET status = 'deleted' WHERE id = ?").run(id);
  }

  purgeAuthLink(id) {
    return this.db.prepare('DELETE FROM auth_links WHERE id = ?').run(id).changes;
  }

  deleteSessionsByEntitlement(entitlementId) {
    this.db.prepare('DELETE FROM sessions WHERE entitlement_id = ?').run(entitlementId);
  }

  // ---------- stats / audit ----------

  overview() {
    const paid = this.db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(CAST(amount AS REAL)), 0) AS total FROM orders WHERE status = 'paid'").get();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const today = this.db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(CAST(amount AS REAL)), 0) AS total FROM orders WHERE status = 'paid' AND paid_at >= ?").get(todayStart.getTime());
    const pending = this.db.prepare("SELECT COUNT(*) AS count FROM orders WHERE status = 'pending'").get();
    const entitlements = this.db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(remaining_uses), 0) AS remaining FROM entitlements WHERE status = 'active'").get();
    const sold = this.db.prepare('SELECT COALESCE(SUM(total_purchased), 0) AS total FROM entitlements').get();
    return {
      paidOrders: paid.count,
      totalUsdt: paid.total,
      todayOrders: today.count,
      todayUsdt: today.total,
      pendingOrders: pending.count,
      activeEntitlements: entitlements.count,
      remainingUses: entitlements.remaining,
      soldUses: sold.total
    };
  }

  audit(action, detail = '') {
    this.db.prepare('INSERT INTO admin_audit (action, detail, created_at) VALUES (?, ?, ?)').run(action, detail, now());
  }

  close() {
    try { this.db.close(); } catch {}
  }
}
