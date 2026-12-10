import { MainClient } from 'binance';
import QRCode from 'qrcode';
import { randomBytes } from 'node:crypto';

const POLL_MS = 20000;

const DEFAULT_NETWORKS = [
  { code: 'TRX', label: 'TRC20', fee: '1.5', address: '', enabled: false },
  { code: 'BSC', label: 'BEP20', fee: '0.01', address: '', enabled: false },
  { code: 'MATIC', label: 'Polygon', fee: '0.011', address: '', enabled: false },
  { code: 'ETH', label: 'ERC20', fee: '0.3', address: '', enabled: false }
];

const NETWORK_LABELS = {
  TRX: 'TRC20',
  BSC: 'BEP20',
  MATIC: 'Polygon',
  POL: 'Polygon',
  ETH: 'ERC20'
};

let clientCache = { signature: '', client: null };
let addressCache = new Map();
let polling = false;
let pollTimer = null;

function readString(store, key, fallback = '') {
  const value = store.getSetting(`pay.${key}`, fallback);
  return value == null ? fallback : String(value);
}

export function networkLabel(code) {
  return NETWORK_LABELS[String(code || '').toUpperCase()] || String(code || '').toUpperCase();
}

function normalizeNetworks(raw, store) {
  let list = [];
  try {
    const parsed = Array.isArray(raw) ? raw : JSON.parse(raw || '[]');
    if (Array.isArray(parsed)) {
      list = parsed.map(item => ({
        code: String(item.code || '').trim().toUpperCase(),
        label: String(item.label || networkLabel(item.code)).trim() || networkLabel(item.code),
        fee: String(item.fee == null ? '' : item.fee).trim(),
        address: String(item.address || '').trim(),
        enabled: Boolean(item.enabled)
      })).filter(item => item.code);
    }
  } catch {}

  // 兼容旧版单网络设置：pay.network + pay.address
  if (!list.length) {
    const legacyCode = readString(store, 'network', 'TRX').toUpperCase() || 'TRX';
    const legacyAddress = readString(store, 'address', '').trim();
    const hasApi = Boolean(readString(store, 'apiKey', '').trim() && readString(store, 'apiSecret', '').trim());
    list = DEFAULT_NETWORKS.map(item => ({
      ...item,
      enabled: hasApi || (item.code === legacyCode && Boolean(legacyAddress)),
      address: item.code === legacyCode ? legacyAddress : ''
    }));
  }

  // 确保四个默认网络始终可配置
  for (const def of DEFAULT_NETWORKS) {
    if (!list.some(item => item.code === def.code)) list.push({ ...def });
  }
  const order = new Map(DEFAULT_NETWORKS.map((item, index) => [item.code, index]));
  return list.sort((a, b) => (order.get(a.code) ?? 99) - (order.get(b.code) ?? 99));
}

export function getPaymentSettings(store) {
  const price = Number(readString(store, 'price', 1));
  const ttl = Number(readString(store, 'ttl', 30));
  const networks = normalizeNetworks(readString(store, 'networks', ''), store);
  return {
    coin: (readString(store, 'coin', 'USDT') || 'USDT').toUpperCase(),
    pricePerUse: Number.isFinite(price) && price > 0 ? price : 1,
    orderTtlMinutes: Number.isFinite(ttl) && ttl >= 5 ? ttl : 30,
    apiKey: readString(store, 'apiKey').trim(),
    apiSecret: readString(store, 'apiSecret').trim(),
    mock: readString(store, 'mock', '0') === '1',
    networks
  };
}

export function savePaymentSettings(store, settings) {
  const networks = Array.isArray(settings.networks) ? settings.networks : [];
  store.setSetting('pay.networks', JSON.stringify(networks));
  store.setSetting('pay.coin', settings.coin || 'USDT');
  store.setSetting('pay.price', String(settings.pricePerUse ?? 1));
  store.setSetting('pay.ttl', String(settings.orderTtlMinutes ?? 30));
  store.setSetting('pay.apiKey', settings.apiKey || '');
  store.setSetting('pay.apiSecret', settings.apiSecret || '');
  store.setSetting('pay.mock', settings.mock ? '1' : '0');
  // 保留旧字段，方便旧数据/外部脚本读取
  const first = networks.find(network => network.enabled) || networks[0];
  if (first) {
    store.setSetting('pay.network', first.code || 'TRX');
    store.setSetting('pay.address', first.address || '');
  }
  addressCache.clear();
  clientCache = { signature: '', client: null };
}

export function paymentConfigured(store) {
  const settings = getPaymentSettings(store);
  return settings.mock || settings.networks.some(network => network.enabled && (network.address || (settings.apiKey && settings.apiSecret)));
}

export function paymentPublicConfig(store) {
  const settings = getPaymentSettings(store);
  const enabled = settings.networks.filter(network => network.enabled);
  const primary = enabled[0] || settings.networks.find(network => network.enabled) || settings.networks[0];
  return {
    configured: paymentConfigured(store),
    mock: settings.mock,
    coin: settings.coin,
    network: primary ? primary.code : 'TRX',
    networks: enabled.map(network => ({
      code: network.code,
      label: network.label,
      fee: network.fee
    })),
    pricePerUse: settings.pricePerUse,
    orderTtlMinutes: settings.orderTtlMinutes,
    autoConfirm: !settings.mock && Boolean(settings.apiKey && settings.apiSecret),
    staticAddress: enabled.some(network => Boolean(network.address))
  };
}

function getClient(settings) {
  if (!settings.apiKey || !settings.apiSecret) return null;
  const signature = `${settings.apiKey}\u0000${settings.apiSecret}`;
  if (clientCache.signature !== signature) {
    clientCache = {
      signature,
      client: new MainClient({ api_key: settings.apiKey, api_secret: settings.apiSecret })
    };
  }
  return clientCache.client;
}

export function orderId() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}${randomBytes(3).toString('hex').toUpperCase()}`;
}

export function normalizeAmount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0.00';
  return n.toFixed(2);
}

export async function getDepositAddress(store, network) {
  const settings = getPaymentSettings(store);
  if (settings.mock) {
    return { address: 'TMDMockDepositAddressDoNotSendUSDT9999', coin: settings.coin, network: network.code, tag: '' };
  }
  if (network.address) {
    return { address: network.address, coin: settings.coin, network: network.code, tag: '' };
  }
  const client = getClient(settings);
  if (!client) throw new Error(`${network.label} 收款地址未配置，请到管理后台「收款设置」填写`);
  const key = `${settings.coin}:${network.code}`;
  if (addressCache.has(key)) return addressCache.get(key);
  const result = await client.getDepositAddress({ coin: settings.coin, network: network.code });
  const address = result?.address || '';
  if (!address) throw new Error(`无法获取 ${settings.coin}-${network.label} 充值地址，请检查币种/网络配置`);
  const value = { address, coin: settings.coin, network: network.code, tag: result?.tag || '' };
  addressCache.set(key, value);
  return value;
}

export async function createOrder(store, { quantity, clientId, sessionId = null, entitlementId = null, networkCode = '', ip = '', userAgent = '' }) {
  const settings = getPaymentSettings(store);
  const enabled = settings.networks.filter(network => network.enabled);
  const network = enabled.find(item => item.code === String(networkCode || '').toUpperCase()) || enabled[0];
  if (!network) throw new Error('当前没有可用的收款网络，请到管理后台配置');
  if (!network.address && !(settings.apiKey && settings.apiSecret) && !settings.mock) {
    throw new Error(`${network.label} 收款地址未配置，请联系管理员`);
  }
  const address = await getDepositAddress(store, network);
  const qty = Math.max(1, Math.min(100, Math.floor(Number(quantity) || 1)));
  const amount = normalizeAmount(qty * settings.pricePerUse);
  const id = orderId();
  return store.createOrder({
    id,
    clientId,
    sessionId,
    entitlementId,
    quantity: qty,
    amount,
    coin: settings.coin,
    network: network.code,
    address: address.address,
    expiresAt: Date.now() + settings.orderTtlMinutes * 60 * 1000,
    ip,
    userAgent
  });
}

export async function orderView(order) {
  if (!order) return null;
  let qr = null;
  if (order.status === 'pending' || order.status === 'expired') {
    try {
      qr = await QRCode.toDataURL(order.address, { margin: 1, width: 260, errorCorrectionLevel: 'M' });
    } catch {}
  }
  return {
    id: order.id,
    quantity: order.quantity,
    amount: order.amount,
    coin: order.coin,
    network: order.network,
    networkLabel: networkLabel(order.network),
    address: order.address,
    status: order.status,
    txId: order.tx_id,
    createdAt: order.created_at,
    expiresAt: order.expires_at,
    paidAt: order.paid_at,
    qr
  };
}

function normalizeDeposit(record) {
  let network = String(record.network || '').toUpperCase();
  if (network === 'POL') network = 'MATIC';
  return {
    txId: record.txId || record.txid || '',
    coin: String(record.coin || '').toUpperCase(),
    network,
    amount: String(Number(record.amount)),
    status: Number(record.status),
    insertTime: Number(record.insertTime) || Date.now(),
    raw: record
  };
}

async function fetchDeposits(store, sinceMs, extra = {}) {
  const settings = getPaymentSettings(store);
  if (settings.mock) return [];
  const client = getClient(settings);
  if (!client) return [];
  const result = await client.getDepositHistory({ coin: settings.coin, startTime: Math.max(0, sinceMs), limit: 1000, ...extra });
  return Array.isArray(result) ? result.map(normalizeDeposit) : [];
}

/** 将订单入账：给授权加次数并绑定浏览器会话 */
export function creditOrder(store, order, { txId = null, note = null } = {}) {
  if (!order) return null;
  const fresh = store.getOrder(order.id);
  if (!fresh) return null;
  if (fresh.status === 'paid') return fresh;
  order = fresh;

  store.db.exec('BEGIN IMMEDIATE');
  try {
    let entitlementId = order.entitlement_id;
    if (!entitlementId && order.session_id) {
      const session = store.getSession(order.session_id);
      if (session) entitlementId = session.entitlement_id;
    }
    if (!entitlementId && order.client_id) {
      const session = store.getSession(order.client_id);
      if (session) entitlementId = session.entitlement_id;
    }
    if (!entitlementId) {
      const created = store.createEntitlement({ uses: 0, note: `订单 ${order.id}` });
      entitlementId = created.id;
    }

    store.addUses(entitlementId, order.quantity);

    if (order.session_id && store.getSession(order.session_id)) {
      // 已登录用户加购：沿用原会话
    } else if (order.client_id && !store.getSession(order.client_id)) {
      store.createSession(order.client_id, entitlementId, {
        userAgent: order.user_agent || '',
        ip: order.ip || ''
      });
    }

    const updated = store.markOrderPaid(order.id, { txId, note });
    if (txId) store.linkDeposit(txId, order.id);
    store.db.exec('COMMIT');
    return updated;
  } catch (error) {
    try { store.db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

/** 扫描充值记录并自动匹配订单 */
export async function processDeposits(store, logger = console) {
  const settings = getPaymentSettings(store);
  if (settings.mock || !settings.apiKey || !settings.apiSecret) return { checked: 0, matched: 0 };
  const networkCodes = new Set(settings.networks.filter(n => n.enabled).map(n => n.code));
  if (!networkCodes.size) return { checked: 0, matched: 0 };
  const last = Number(store.getSetting('lastDepositCheck', 0)) || Date.now() - 24 * 3600 * 1000;
  const since = Math.max(0, last - 10 * 60 * 1000);
  const deposits = await fetchDeposits(store, since);
  let matched = 0;
  for (const deposit of deposits) {
    if (!deposit.txId) continue;
    const existing = store.getDeposit(deposit.txId);
    if (existing?.order_id) continue;
    store.saveDeposit(deposit);
    if (deposit.status !== 1) continue;
    if (deposit.coin !== settings.coin || !networkCodes.has(deposit.network)) continue;
    if (store.getOrderByTx(deposit.txId)) continue;
    const order = store.findMatchableOrder(deposit.amount, settings.coin, deposit.network, deposit.insertTime);
    if (!order) continue;
    try {
      creditOrder(store, order, { txId: deposit.txId });
      matched += 1;
      logger.log?.(`[pay] 充值匹配成功: ${deposit.txId} -> 订单 ${order.id} (${deposit.amount} ${settings.coin}-${deposit.network})`);
    } catch (error) {
      logger.error?.(`[pay] 订单 ${order.id} 入账失败:`, error?.message || error);
    }
  }
  store.setSetting('lastDepositCheck', Date.now());

  // 重试历史未匹配充值
  const unmatched = store.listUnmatchedDeposits(200);
  for (const deposit of unmatched) {
    if (Number(deposit.status) !== 1) continue;
    if (String(deposit.coin).toUpperCase() !== settings.coin || !networkCodes.has(String(deposit.network).toUpperCase())) continue;
    if (store.getOrderByTx(deposit.tx_id)) continue;
    const order = store.findMatchableOrder(deposit.amount, settings.coin, String(deposit.network).toUpperCase(), deposit.insert_time);
    if (!order) continue;
    try {
      creditOrder(store, order, { txId: deposit.tx_id });
      matched += 1;
      logger.log?.(`[pay] 历史充值补匹配: ${deposit.tx_id} -> 订单 ${order.id}`);
    } catch (error) {
      logger.error?.(`[pay] 历史充值 ${deposit.tx_id} 入账失败:`, error?.message || error);
    }
  }

  return { checked: deposits.length, matched };
}

/** 用户回填 TxID 时精确校验 */
export async function verifyTxId(store, order, txId) {
  const clean = String(txId || '').trim();
  if (!clean) throw new Error('请填写交易哈希 TxID');
  const settings = getPaymentSettings(store);
  if (settings.mock) return creditOrder(store, order, { txId: clean, note: 'mock' });
  const client = getClient(settings);
  if (!client) throw new Error('支付通道未配置 API，无法自动验证');
  const deposits = await fetchDeposits(store, Date.now() - 48 * 3600 * 1000, { txId: clean });
  const deposit = deposits.find(item => item.txId.toLowerCase() === clean.toLowerCase());
  if (!deposit) throw new Error('没有查到这笔充值，请确认 TxID 和网络是否正确');
  if (deposit.status !== 1) throw new Error('这笔充值还未确认到账，请稍后再试');
  if (deposit.coin !== settings.coin || deposit.network !== String(order.network).toUpperCase()) {
    throw new Error(`币种/网络不匹配，本订单只收 ${settings.coin}-${networkLabel(order.network)}`);
  }
  if (Math.abs(Number(deposit.amount) - Number(order.amount)) > 1e-6) {
    throw new Error(`金额不匹配：订单应付 ${order.amount}，实际充值 ${deposit.amount}`);
  }
  const used = store.getOrderByTx(deposit.txId);
  if (used && used.id !== order.id) throw new Error('该 TxID 已用于其他订单');
  store.saveDeposit(deposit);
  return creditOrder(store, order, { txId: deposit.txId });
}

/** 测试模式：直接把订单标记为已支付 */
export function mockPay(store, order) {
  const settings = getPaymentSettings(store);
  if (!settings.mock) throw new Error('当前不是测试模式');
  return creditOrder(store, order, { txId: `MOCK-${order.id}`, note: 'mock payment' });
}

export function startPaymentPolling(store, logger = console) {
  if (pollTimer) return;
  const tick = async () => {
    if (polling) return;
    polling = true;
    try {
      await processDeposits(store, logger);
    } catch (error) {
      logger.error?.('[pay] 充值轮询失败:', error?.message || error);
    } finally {
      polling = false;
    }
  };
  pollTimer = setInterval(tick, POLL_MS);
  setTimeout(tick, 3000);
  logger.log?.(`[pay] 充值轮询已启动，每 ${Math.round(POLL_MS / 1000)} 秒一次（后台配置 API 后自动生效）`);
}
