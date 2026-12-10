import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { extractRefreshToken } from './extractor.js';
import { Store } from './store.js';
import {
  attachSession,
  ensureClientId,
  requirePageAuth,
  requireApiAuth,
  setCookie,
  clearCookie,
  adminPasswordConfigured,
  setAdminPassword,
  adminLogin,
  getAdminSession,
  adminLogout,
  requireAdmin
} from './auth.js';
import {
  paymentPublicConfig,
  paymentConfigured,
  createOrder,
  orderView,
  mockPay,
  verifyTxId,
  creditOrder,
  getPaymentSettings,
  savePaymentSettings,
  startPaymentPolling
} from './payments.js';

const PORT = Number(process.env.PORT) || 20000;
const HOST = process.env.HOST || '0.0.0.0';
const CONCURRENCY = Math.max(1, Math.min(10, Number(process.env.CONCURRENCY) || 2));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const RECORDINGS_DIR = path.join(ROOT, 'recordings');
const PROFILES_DIR = path.join(ROOT, 'profiles');
const DATA_DIR = path.join(ROOT, 'data');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');

const store = new Store(DATA_DIR);

const jobs = new Map();
const pendingCodes = new Map();
const earlyCodes = new Map();
const sseClients = new Map(); // res -> sessionId
const queue = [];
let activeCount = 0;
let persistTimer = null;

function detectUrls() {
  const urls = [];
  const envIp = (process.env.HOST_IP || '').trim();
  if (envIp) urls.push(`http://${envIp}:${PORT}`);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      if (/^172\.(1[6-9]|2\d|3[01])\./.test(address.address)) continue;
      urls.push(`http://${address.address}:${PORT}`);
    }
  }
  return [...new Set(urls)];
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(attachSession(store));

function publicJob(job) {
  return {
    id: job.id,
    email: job.email,
    status: job.status,
    stage: job.stage,
    rt: job.rt || null,
    scope: job.scope || null,
    error: job.error || null,
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null
  };
}

function storedJob(job) {
  return {
    ...publicJob(job),
    ownerSessionId: job.ownerSessionId || null,
    entitlementId: job.entitlementId || null,
    creditState: job.creditState || 'none'
  };
}

function jobsForSession(sessionId) {
  if (!sessionId) return [];
  return [...jobs.values()].filter(job => job.ownerSessionId === sessionId).map(publicJob);
}

function broadcast() {
  for (const [res, sessionId] of sseClients) {
    res.write(`data: ${JSON.stringify(jobsForSession(sessionId))}\n\n`);
  }
}

async function persistJobs() {
  const payload = JSON.stringify([...jobs.values()].map(storedJob).slice(-200), null, 2);
  const tmp = `${JOBS_FILE}.tmp`;
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(tmp, payload, { mode: 0o600 });
  await fs.rename(tmp, JOBS_FILE);
}

function persistSoon() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistJobs().catch(error => console.error('任务持久化失败:', error.message));
  }, 300);
}

function update(job, patch) {
  Object.assign(job, patch);
  broadcast();
  persistSoon();
}

async function loadJobs() {
  try {
    const list = JSON.parse(await fs.readFile(JOBS_FILE, 'utf8'));
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item?.id || !item.email) continue;
      const interrupted = item.status === 'running' || item.status === 'queued';
      jobs.set(item.id, {
        ...item,
        password: '',
        twofa: '',
        state: '',
        status: interrupted ? 'failed' : item.status,
        stage: interrupted ? '已中断' : item.stage || '',
        error: interrupted ? '服务重启，任务已中断，请重新提交' : item.error || null,
        rt: item.rt || null,
        finishedAt: interrupted ? Date.now() : item.finishedAt || null,
        creditState: interrupted ? 'released' : item.creditState || 'none'
      });
    }
    if (jobs.size) persistSoon();
  } catch {}
}

function parseLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const parts = line.split(/\s*-{3,}\s*/);
      if (parts.length < 3) return null;
      const [email, password, ...twofaParts] = parts;
      return {
        email: email.trim(),
        password: password.trim(),
        twofa: twofaParts.join('----').trim()
      };
    })
    .filter(item => item && item.email.includes('@') && item.password && item.twofa);
}

function enqueue(job) {
  queue.push(job);
  pump();
}

async function pump() {
  while (activeCount < CONCURRENCY) {
    const job = queue.shift();
    if (!job) return;
    activeCount += 1;
    runJob(job).finally(() => {
      activeCount -= 1;
      pump();
    });
  }
}

async function runJob(job) {
  job.status = 'running';
  job.startedAt = Date.now();
  update(job, {});

  try {
    const result = await extractRefreshToken(job, {
      recordingsDir: RECORDINGS_DIR,
      profilesDir: PROFILES_DIR,
      onStage: stage => update(job, { stage }),
      waitForCode: timeout => new Promise((resolve, reject) => {
        const early = earlyCodes.get(job.state);
        if (early) {
          earlyCodes.delete(job.state);
          if (early.error || !early.code) reject(new Error(`Google 返回错误: ${early.error || '缺少 code'}`));
          else resolve(early.code);
          return;
        }
        const timer = setTimeout(() => {
          pendingCodes.delete(job.state);
          reject(new Error('等待授权回调超时（90 秒）'));
        }, timeout);
        pendingCodes.set(job.state, { resolve, timer });
      })
    });

    // 只有成功提取才真正扣次数
    if (job.creditState === 'reserved' && job.entitlementId) {
      store.settleUse(job.entitlementId, 1);
      job.creditState = 'charged';
    }

    update(job, {
      status: 'success',
      stage: '完成',
      rt: result.refreshToken,
      scope: result.scope,
      finishedAt: Date.now()
    });
  } catch (error) {
    // 失败自动退回预占次数
    if (job.creditState === 'reserved' && job.entitlementId) {
      store.releaseUses(job.entitlementId, 1);
      job.creditState = 'released';
    }
    update(job, {
      status: 'failed',
      stage: '失败',
      error: error?.message || String(error),
      finishedAt: Date.now()
    });
  }
}

// ---------- 页面 ----------

app.get('/', requirePageAuth(), (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
app.get('/index.html', requirePageAuth(), (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
app.get('/pay', ensureClientId(), (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'pay.html')));
app.get('/admin', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin.html')));

function authErrorPage(message) {
  return `<html><body style="font-family:system-ui;padding:40px;max-width:620px;margin:0 auto"><h2>授权链接不可用</h2><p>${message}</p><p><a href="/">返回首页</a></p></body></html>`;
}

// 授权链接入口：打开即绑定当前浏览器，进入操作页
app.get('/auth/:token', ensureClientId(), (req, res) => {
  const link = store.getAuthLinkByToken(req.params.token);
  if (!link || link.status !== 'active') return res.status(404).type('html').send(authErrorPage('链接不存在或已被删除。'));
  if (Number(link.expires_at) < Date.now()) return res.status(410).type('html').send(authErrorPage('链接已过期，请联系管理员重新生成。'));
  if (link.used_client_id && link.used_client_id !== req.clientId) {
    return res.status(403).type('html').send(authErrorPage('该链接已绑定其他浏览器，不能重复使用。'));
  }

  let entitlementId = link.entitlement_id;
  if (!entitlementId) {
    const entitlement = store.createEntitlement({ uses: Math.max(1, Number(link.slots) || 1), note: `授权链接 ${link.name || link.id}` });
    entitlementId = entitlement.id;
    store.markAuthLinkUsed(link.id, req.clientId, entitlementId);
  } else {
    const entitlement = store.getEntitlement(entitlementId);
    if (!entitlement || entitlement.status !== 'active') {
      return res.status(403).type('html').send(authErrorPage('授权已被撤销，请联系管理员。'));
    }
  }

  // 同一链接同一浏览器，重新发放有效会话
  const maxAge = Math.max(1, Math.floor((Number(link.expires_at) - Date.now()) / 1000));
  store.createSession(req.clientId, entitlementId, {
    userAgent: req.headers['user-agent'] || '',
    ip: req.ip,
    expiresAt: Number(link.expires_at)
  });
  setCookie(req, res, 'rt_session', req.clientId, { maxAge });
  res.redirect('/');
});

app.use(express.static(PUBLIC_DIR, { index: false }));

// 失败截图只允许任务所属浏览器访问
app.get('/recordings/:file', (req, res) => {
  if (!req.session) return res.status(401).json({ message: '请先购买使用次数' });
  const file = path.basename(String(req.params.file || ''));
  const match = file.match(/^([a-f0-9-]{36})\.png$/i);
  if (!match) return res.status(404).end();
  const job = jobs.get(match[1]);
  if (!job || job.ownerSessionId !== req.session.id) return res.status(404).end();
  res.sendFile(path.join(RECORDINGS_DIR, file), error => {
    if (error && !res.headersSent) res.status(404).end();
  });
});

// ---------- Google OAuth 回调 ----------

app.get('/oauth-callback', (req, res) => {
  const { code, state, error } = req.query;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end('<html><body style="font-family:system-ui;padding:40px"><h2>授权完成</h2><p>可以关闭此页面。</p></body></html>');

  const entry = pendingCodes.get(String(state));
  if (!entry) {
    earlyCodes.set(String(state), { code, error });
    return;
  }
  clearTimeout(entry.timer);
  pendingCodes.delete(String(state));
  if (error || !code) entry.resolve(new Error(`Google 返回错误: ${error || '缺少 code'}`));
  else entry.resolve(code);
});

// ---------- 支付 API ----------

const payApi = express.Router();
payApi.use(ensureClientId());

function bindBrowser(req, res, order) {
  const preferred = order.session_id && store.getSession(order.session_id)
    ? order.session_id
    : order.client_id;
  const session = store.getSession(preferred);
  if (session && session.entitlement_status === 'active') {
    setCookie(req, res, 'rt_session', preferred, { maxAge: 365 * 24 * 3600 });
    return true;
  }
  return false;
}

function ownOrder(req, id) {
  const order = store.getOrder(id);
  if (!order) return null;
  if (order.client_id === req.clientId) return order;
  if (req.session && order.session_id === req.session.id) return order;
  return null;
}

payApi.get('/config', (req, res) => {
  res.json({
    ...paymentPublicConfig(store),
    paid: Boolean(req.session),
    entitlement: req.entitlement || null
  });
});

payApi.get('/status', (req, res) => {
  res.json({
    paid: Boolean(req.session),
    entitlement: req.entitlement || null,
    orders: store.listOrdersByClient(req.clientId, 10).map(order => ({
      id: order.id,
      quantity: order.quantity,
      amount: order.amount,
      status: order.status,
      createdAt: order.created_at,
      paidAt: order.paid_at
    }))
  });
});

const orderAttempts = new Map();
function orderRateLimited(ip) {
  const ts = Date.now();
  const list = (orderAttempts.get(ip) || []).filter(item => ts - item < 60_000);
  list.push(ts);
  orderAttempts.set(ip, list);
  return list.length > 20;
}

payApi.post('/orders', async (req, res) => {
  try {
    if (!paymentConfigured(store)) {
      return res.status(503).json({ message: '支付通道未配置，请联系管理员' });
    }
    if (orderRateLimited(req.ip)) {
      return res.status(429).json({ message: '创建订单太频繁，请稍后再试' });
    }
    const quantity = Math.max(1, Math.min(100, Math.floor(Number(req.body?.quantity) || 1)));
    const order = await createOrder(store, {
      quantity,
      networkCode: req.body?.network || '',
      clientId: req.clientId,
      sessionId: req.session?.id || null,
      entitlementId: req.session?.entitlement?.id || null,
      ip: req.ip,
      userAgent: req.headers['user-agent'] || ''
    });
    res.json(await orderView(order));
  } catch (error) {
    console.error('[pay] 创建订单失败:', error?.message || error);
    res.status(500).json({ message: error?.message || '创建订单失败' });
  }
});

payApi.get('/orders/:id', async (req, res) => {
  const order = ownOrder(req, req.params.id);
  if (!order) return res.status(404).json({ message: '订单不存在' });
  if (order.status === 'paid') {
    bindBrowser(req, res, order);
  }
  let entitlement = req.entitlement;
  if (!entitlement) {
    const session = store.getSession(order.client_id);
    if (session) {
      entitlement = {
        licenseKey: session.license_key,
        remainingUses: session.remaining_uses,
        reservedUses: session.reserved_uses,
        availableUses: Math.max(0, session.remaining_uses - session.reserved_uses)
      };
    }
  }
  res.json({ ...(await orderView(order)), entitlement });
});

payApi.post('/orders/:id/txid', async (req, res) => {
  try {
    const order = ownOrder(req, req.params.id);
    if (!order) return res.status(404).json({ message: '订单不存在' });
    if (order.status === 'paid') return res.json(await orderView(order));
    const updated = await verifyTxId(store, order, req.body?.txId);
    bindBrowser(req, res, updated);
    res.json(await orderView(updated));
  } catch (error) {
    res.status(400).json({ message: error?.message || '校验失败' });
  }
});

payApi.post('/orders/:id/cancel', async (req, res) => {
  try {
    const order = ownOrder(req, req.params.id);
    if (!order) return res.status(404).json({ message: '订单不存在' });
    if (order.status === 'paid') return res.status(400).json({ message: '已支付订单不能取消' });
    if (order.status === 'cancelled') return res.json(await orderView(order));
    if (!['pending', 'expired'].includes(order.status)) {
      return res.status(400).json({ message: `当前状态（${order.status}）不能取消` });
    }
    store.setOrderStatus(order.id, 'cancelled', '用户取消');
    res.json(await orderView(store.getOrder(order.id)));
  } catch (error) {
    res.status(400).json({ message: error?.message || '取消订单失败' });
  }
});

payApi.post('/orders/:id/mock-pay', async (req, res) => {
  try {
    if (!getPaymentSettings(store).mock) return res.status(404).end();
    const order = ownOrder(req, req.params.id);
    if (!order) return res.status(404).json({ message: '订单不存在' });
    const updated = mockPay(store, order);
    bindBrowser(req, res, updated);
    res.json(await orderView(updated));
  } catch (error) {
    res.status(400).json({ message: error?.message || '模拟支付失败' });
  }
});

app.use('/api/pay', payApi);

// ---------- 账号信息 ----------

app.get('/api/me', requireApiAuth(), (req, res) => {
  res.json({
    licenseKey: req.entitlement.licenseKey,
    remainingUses: req.entitlement.remainingUses,
    reservedUses: req.entitlement.reservedUses,
    availableUses: req.entitlement.availableUses,
    totalPurchased: req.entitlement.totalPurchased
  });
});

app.get('/api/info', (_req, res) => {
  res.json({ port: PORT, urls: detectUrls(), concurrency: CONCURRENCY, payment: paymentConfigured(store) });
});

// ---------- 任务 API（按浏览器会话隔离） ----------

app.get('/api/jobs', requireApiAuth(), (req, res) => {
  res.json(jobsForSession(req.session.id));
});

app.get('/api/events', requireApiAuth(), (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  res.write(`data: ${JSON.stringify(jobsForSession(req.session.id))}\n\n`);
  sseClients.set(res, req.session.id);
  req.on('close', () => sseClients.delete(res));
});

app.post('/api/jobs', requireApiAuth(), (req, res) => {
  const parsed = parseLines(req.body?.text);
  if (!parsed.length) {
    return res.status(400).json({ message: '没有解析到有效账号，格式应为 邮箱----密码----2FA密钥' });
  }

  const entitlement = store.getEntitlement(req.entitlement.id);
  const available = Math.max(0, entitlement.remaining_uses - entitlement.reserved_uses);
  if (parsed.length > available) {
    return res.status(402).json({
      message: `可用次数不足：本次需要 ${parsed.length} 次，当前可用 ${available} 次`,
      code: 'NO_CREDITS'
    });
  }

  const ids = [];
  for (const item of parsed) {
    if (!store.reserveUses(req.entitlement.id, 1)) {
      return res.status(402).json({ message: '可用次数不足，请先购买次数', code: 'NO_CREDITS' });
    }
    const existing = [...jobs.values()].find(job => job.email === item.email && job.ownerSessionId === req.session.id);
    if (existing) {
      jobs.delete(existing.id);
      const index = queue.indexOf(existing);
      if (index >= 0) queue.splice(index, 1);
      if (existing.creditState === 'reserved') store.releaseUses(existing.entitlementId, 1);
    }
    const job = {
      id: randomUUID(),
      email: item.email,
      password: item.password,
      twofa: item.twofa,
      state: `${Date.now()}${Math.random().toString(36).slice(2, 8)}`,
      status: 'queued',
      stage: '排队中',
      rt: null,
      error: null,
      createdAt: Date.now(),
      ownerSessionId: req.session.id,
      entitlementId: req.entitlement.id,
      creditState: 'reserved'
    };
    jobs.set(job.id, job);
    ids.push(job.id);
    queue.push(job);
  }

  broadcast();
  persistSoon();
  pump();
  res.json({ ids });
});

app.delete('/api/jobs', requireApiAuth(), (req, res) => {
  for (const job of [...jobs.values()]) {
    if (job.ownerSessionId !== req.session.id) continue;
    if (job.status === 'running') continue;
    if (job.creditState === 'reserved') store.releaseUses(job.entitlementId, 1);
    jobs.delete(job.id);
  }
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    if (queue[i].ownerSessionId === req.session.id) queue.splice(i, 1);
  }
  broadcast();
  persistSoon();
  res.json({ ok: true });
});

app.delete('/api/jobs/:id', requireApiAuth(), (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.ownerSessionId !== req.session.id) {
    return res.status(404).json({ message: '任务不存在' });
  }
  if (job.status === 'running') {
    return res.status(409).json({ message: '任务正在运行，完成后再重置' });
  }
  const index = queue.indexOf(job);
  if (index >= 0) queue.splice(index, 1);
  if (job.creditState === 'reserved') store.releaseUses(job.entitlementId, 1);
  earlyCodes.delete(job.state);
  jobs.delete(job.id);
  broadcast();
  persistSoon();
  res.json({ ok: true });
});

// ---------- 管理后台 API ----------

const loginAttempts = new Map();
function loginRateLimited(ip) {
  const ts = Date.now();
  const list = (loginAttempts.get(ip) || []).filter(item => ts - item < 10 * 60_000);
  list.push(ts);
  loginAttempts.set(ip, list);
  return list.length > 10;
}

app.get('/api/admin/status', (req, res) => {
  const token = req.cookies?.admin_session;
  res.json({
    configured: adminPasswordConfigured(store),
    loggedIn: Boolean(getAdminSession(token))
  });
});

app.post('/api/admin/setup', (req, res) => {
  if (adminPasswordConfigured(store)) {
    return res.status(409).json({ message: '后台密码已设置，请直接登录' });
  }
  if (loginRateLimited(req.ip)) return res.status(429).json({ message: '尝试次数过多，请 10 分钟后再试' });
  const password = String(req.body?.password || '');
  const confirm = String(req.body?.confirmPassword || '');
  if (password.length < 8) return res.status(400).json({ message: '后台密码至少 8 位' });
  if (password.length > 128) return res.status(400).json({ message: '后台密码过长' });
  if (password !== confirm) return res.status(400).json({ message: '两次输入的密码不一致' });
  setAdminPassword(store, password);
  store.audit('admin.password.set', `ip=${req.ip}`);
  const token = adminLogin(store, password, req.ip);
  setCookie(req, res, 'admin_session', token, { maxAge: 12 * 3600, sameSite: 'Strict' });
  res.json({ ok: true });
});

app.post('/api/admin/login', (req, res) => {
  if (!adminPasswordConfigured(store)) {
    return res.status(409).json({ message: '首次使用请先设置后台密码', code: 'ADMIN_SETUP_REQUIRED' });
  }
  if (loginRateLimited(req.ip)) return res.status(429).json({ message: '尝试次数过多，请 10 分钟后再试' });
  const token = adminLogin(store, req.body?.password, req.ip);
  if (!token) return res.status(401).json({ message: '密码错误' });
  setCookie(req, res, 'admin_session', token, { maxAge: 12 * 3600, sameSite: 'Strict' });
  res.json({ ok: true });
});

app.post('/api/admin/logout', requireAdmin(), (req, res) => {
  adminLogout(req.adminToken);
  clearCookie(req, res, 'admin_session');
  res.json({ ok: true });
});

app.get('/api/admin/overview', requireAdmin(), (_req, res) => {
  res.json({ ...store.overview(), adminConfigured: adminPasswordConfigured(store), payment: paymentPublicConfig(store) });
});

function adminPaymentView() {
  const settings = getPaymentSettings(store);
  const apiKeyMasked = settings.apiKey
    ? `${settings.apiKey.slice(0, 4)}****${settings.apiKey.slice(-4)}`
    : '';
  return {
    coin: settings.coin,
    pricePerUse: settings.pricePerUse,
    orderTtlMinutes: settings.orderTtlMinutes,
    mock: settings.mock,
    networks: settings.networks,
    hasApiKey: Boolean(settings.apiKey),
    hasApiSecret: Boolean(settings.apiSecret),
    apiKeyMasked,
    configured: paymentConfigured(store),
    autoConfirm: !settings.mock && Boolean(settings.apiKey && settings.apiSecret)
  };
}

app.get('/api/admin/payment-settings', requireAdmin(), (_req, res) => {
  res.json({ settings: adminPaymentView() });
});

app.post('/api/admin/payment-settings', requireAdmin(), (req, res) => {
  const body = req.body || {};
  const current = getPaymentSettings(store);
  const networks = Array.isArray(body.networks)
    ? body.networks.map(item => ({
        code: String(item.code || '').trim().toUpperCase(),
        label: String(item.label || item.code || '').trim() || String(item.code || '').trim().toUpperCase(),
        fee: String(item.fee == null ? '' : item.fee).trim(),
        address: String(item.address || '').trim(),
        enabled: Boolean(item.enabled)
      })).filter(item => item.code)
    : current.networks;
  const next = {
    coin: String(body.coin ?? current.coin).trim().toUpperCase() || current.coin,
    pricePerUse: body.pricePerUse !== undefined ? Number(body.pricePerUse) : current.pricePerUse,
    orderTtlMinutes: body.orderTtlMinutes !== undefined ? Number(body.orderTtlMinutes) : current.orderTtlMinutes,
    apiKey: body.apiKey !== undefined ? String(body.apiKey).trim() : current.apiKey,
    apiSecret: body.clearApiSecret ? '' : (body.apiSecret !== undefined && String(body.apiSecret).trim() ? String(body.apiSecret).trim() : current.apiSecret),
    mock: body.mock !== undefined ? Boolean(body.mock) : current.mock,
    networks
  };
  if (!Number.isFinite(next.pricePerUse) || next.pricePerUse <= 0) {
    return res.status(400).json({ message: '单价必须大于 0' });
  }
  if (!Number.isFinite(next.orderTtlMinutes) || next.orderTtlMinutes < 5 || next.orderTtlMinutes > 120) {
    return res.status(400).json({ message: '订单有效期必须在 5~120 分钟之间' });
  }
  const enabled = networks.filter(network => network.enabled);
  if (!next.mock) {
    if (!enabled.length) return res.status(400).json({ message: '请至少启用一个收款网络' });
    if (!(next.apiKey && next.apiSecret) && enabled.some(network => !network.address)) {
      return res.status(400).json({ message: '每个启用的网络都需要填写收款地址，或配置 Binance API Key/Secret' });
    }
  }
  savePaymentSettings(store, next);
  store.audit('payment.settings', JSON.stringify({ coin: next.coin, networks: networks.map(n => ({ code: n.code, enabled: n.enabled, hasAddress: Boolean(n.address), fee: n.fee })), pricePerUse: next.pricePerUse, orderTtlMinutes: next.orderTtlMinutes, mock: next.mock, hasApiKey: Boolean(next.apiKey) }));
  res.json({ settings: adminPaymentView() });
});

app.get('/api/admin/orders', requireAdmin(), (req, res) => {
  const status = String(req.query.status || '');
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  res.json({ orders: store.listOrders({ status, limit, offset }) });
});

app.post('/api/admin/orders/:id/approve', requireAdmin(), (req, res) => {
  const order = store.getOrder(req.params.id);
  if (!order) return res.status(404).json({ message: '订单不存在' });
  const updated = creditOrder(store, order, { note: `管理员手动补单${req.body?.note ? `：${req.body.note}` : ''}` });
  store.audit('order.approve', `${order.id} by admin`);
  res.json({ ok: true, order: updated });
});

app.post('/api/admin/orders/:id/cancel', requireAdmin(), (req, res) => {
  const order = store.getOrder(req.params.id);
  if (!order) return res.status(404).json({ message: '订单不存在' });
  if (order.status === 'paid') return res.status(400).json({ message: '已支付订单不能取消' });
  store.setOrderStatus(order.id, 'cancelled', req.body?.note || '管理员取消');
  store.audit('order.cancel', order.id);
  res.json({ ok: true });
});

app.delete('/api/admin/orders/:id', requireAdmin(), (req, res) => {
  const order = store.getOrder(req.params.id);
  if (!order) return res.status(404).json({ message: '订单不存在' });
  if (order.status === 'paid') {
    return res.status(400).json({ message: '已支付订单不能删除，请保留作为收入记录' });
  }
  store.deleteOrder(order.id);
  store.audit('order.delete', order.id);
  res.json({ ok: true });
});

function authLinkView(link, req) {
  const status = link.status === 'deleted'
    ? 'deleted'
    : Number(link.expires_at) < Date.now()
      ? 'expired'
      : 'active';
  return {
    id: link.id,
    name: link.name || '',
    slots: link.slots,
    status,
    createdAt: link.created_at,
    expiresAt: link.expires_at,
    usedAt: link.used_at,
    url: `${req.protocol}://${req.get('host')}/auth/${link.token}`
  };
}

app.get('/api/admin/auth-links', requireAdmin(), (req, res) => {
  res.json({ links: store.listAuthLinks(200).map(link => authLinkView(link, req)) });
});

app.post('/api/admin/auth-links', requireAdmin(), (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 100);
  const slots = Math.max(1, Math.min(100, Math.floor(Number(req.body?.slots) || 1)));
  const hours = Math.max(1, Math.min(8760, Number(req.body?.hours) || 24));
  const link = store.createAuthLink({ name, slots, expiresAt: Date.now() + hours * 3600 * 1000 });
  store.audit('authLink.create', `${link.id} slots=${slots} hours=${hours}`);
  res.json({ link: authLinkView(link, req) });
});

app.delete('/api/admin/auth-links/:id', requireAdmin(), (req, res) => {
  const link = store.getAuthLink(req.params.id);
  if (!link) return res.status(404).json({ message: '授权链接不存在' });
  if (link.entitlement_id) {
    store.setEntitlementStatus(link.entitlement_id, 'disabled');
    store.deleteSessionsByEntitlement(link.entitlement_id);
  }
  store.purgeAuthLink(link.id);
  store.audit('authLink.delete', link.id);
  res.json({ ok: true, purged: true });
});

app.get('/api/admin/deposits', requireAdmin(), (_req, res) => {
  res.json({ deposits: store.listUnmatchedDeposits(100) });
});

// ---------- 启动 ----------

await fs.mkdir(RECORDINGS_DIR, { recursive: true });
await fs.mkdir(PROFILES_DIR, { recursive: true });
await fs.mkdir(DATA_DIR, { recursive: true });
await loadJobs();
store.expireOrders();
setInterval(() => store.expireOrders(), 60_000).unref?.();

startPaymentPolling(store);

app.listen(PORT, HOST, () => {
  console.log(`gemini-rt-get 已启动: http://localhost:${PORT}`);
  const urls = detectUrls();
  if (urls.length) urls.forEach(url => console.log(`局域网访问: ${url}`));
  else console.log('未探测到局域网 IP，请用 http://<服务器IP>:<端口> 访问');
  console.log(`支付配置: ${paymentConfigured(store) ? '已启用' : '未配置（请到 /admin 的「收款设置」填写）'}`);
  if (!adminPasswordConfigured(store)) console.log('管理后台: 首次访问 /admin 设置后台密码');
});

process.on('SIGINT', () => { store.close(); process.exit(0); });
process.on('SIGTERM', () => { store.close(); process.exit(0); });
