import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('hex');
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    const value = part.slice(index + 1).trim();
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

function isSecure(req) {
  return req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

export function setCookie(req, res, name, value, { maxAge = null, httpOnly = true, sameSite = 'Lax' } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', `SameSite=${sameSite}`];
  if (httpOnly) parts.push('HttpOnly');
  if (isSecure(req)) parts.push('Secure');
  if (maxAge != null) parts.push(`Max-Age=${Math.floor(maxAge)}`);
  appendSetCookie(res, parts.join('; '));
}

export function clearCookie(req, res, name) {
  setCookie(req, res, name, '', { maxAge: 0 });
}

function appendSetCookie(res, cookie) {
  const current = res.getHeader('Set-Cookie');
  if (!current) res.setHeader('Set-Cookie', [cookie]);
  else if (Array.isArray(current)) res.setHeader('Set-Cookie', [...current, cookie]);
  else res.setHeader('Set-Cookie', [current, cookie]);
}

export function attachSession(store) {
  return (req, _res, next) => {
    req.cookies = parseCookies(req.headers.cookie || '');
    const sid = req.cookies.rt_session;
    if (sid) {
      const session = store.getSession(sid);
      if (session && session.expires_at && session.expires_at < Date.now()) {
        store.deleteSession(sid);
      } else if (session && session.entitlement_status === 'active') {
        req.session = session;
        req.entitlement = {
          id: session.entitlement_id,
          licenseKey: session.license_key,
          remainingUses: session.remaining_uses,
          reservedUses: session.reserved_uses,
          availableUses: Math.max(0, session.remaining_uses - session.reserved_uses),
          totalPurchased: session.total_purchased,
          status: session.entitlement_status
        };
        store.touchSession(sid);
      } else if (session) {
        // 授权被禁用：清掉无效绑定
        store.deleteSession(sid);
      }
    }
    next();
  };
}

export function ensureClientId() {
  return (req, res, next) => {
    req.cookies = req.cookies || parseCookies(req.headers.cookie || '');
    let clientId = req.cookies.pay_client;
    if (!clientId || !/^[a-f0-9]{64}$/.test(clientId)) {
      clientId = randomToken(32);
      setCookie(req, res, 'pay_client', clientId, { maxAge: 365 * 24 * 3600 });
    }
    req.clientId = clientId;
    next();
  };
}

export function requirePageAuth() {
  return (req, res, next) => {
    if (req.session) return next();
    return res.redirect('/pay');
  };
}

export function requireApiAuth() {
  return (req, res, next) => {
    if (req.session) return next();
    return res.status(401).json({ message: '请先购买使用次数', code: 'PAYMENT_REQUIRED' });
  };
}

// ---------- admin sessions（内存态，重启后重新登录） ----------

const ADMIN_HASH_KEY = 'admin.passwordHash';
const adminSessions = new Map();

export function adminPasswordConfigured(store) {
  return Boolean(store.getSetting(ADMIN_HASH_KEY, ''));
}

export function setAdminPassword(store, password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  store.setSetting(ADMIN_HASH_KEY, `scrypt$${salt}$${hash}`);
}

function verifyAdminPassword(store, password) {
  const stored = store.getSetting(ADMIN_HASH_KEY, '');
  if (!stored) return false;
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const candidate = scryptSync(String(password || ''), salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export function adminLogin(store, password, ip = '') {
  if (!adminPasswordConfigured(store) || !verifyAdminPassword(store, password)) return null;
  const token = randomToken(32);
  adminSessions.set(token, { createdAt: Date.now(), expiresAt: Date.now() + 12 * 3600 * 1000, ip });
  return token;
}

export function getAdminSession(token) {
  if (!token) return null;
  const entry = adminSessions.get(token);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    adminSessions.delete(token);
    return null;
  }
  return entry;
}

export function adminLogout(token) {
  if (token) adminSessions.delete(token);
}

export function requireAdmin() {
  return (req, res, next) => {
    const token = req.cookies?.admin_session;
    if (getAdminSession(token)) {
      req.adminToken = token;
      return next();
    }
    return res.status(401).json({ message: '请先登录管理后台' });
  };
}
