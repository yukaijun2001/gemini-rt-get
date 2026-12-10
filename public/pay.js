const $ = id => document.getElementById(id);

const backLink = $('backLink');
const configWarning = $('configWarning');
const unitPriceEl = $('unitPrice');
const totalAmountEl = $('totalAmount');
const networkHint = $('networkHint');
const confirmHint = $('confirmHint');
const networkOptions = $('networkOptions');
const qtyOptions = $('qtyOptions');
const customQtyWrap = $('customQtyWrap');
const customQtyInput = $('customQty');
const createBtn = $('createOrder');
const paymentPanel = $('paymentPanel');
const orderNoEl = $('orderNo');
const countdownEl = $('countdown');
const qrImage = $('qrImage');
const payAmountEl = $('payAmount');
const payNetworkEl = $('payNetwork');
const payAddressEl = $('payAddress');
const copyAddressBtn = $('copyAddress');
const stepNetworkEl = $('stepNetwork');
const stepAmountEl = $('stepAmount');
const txidInput = $('txidInput');
const verifyBtn = $('verifyTxid');
const payMessage = $('payMessage');
const mockPayBtn = $('mockPay');
const cancelOrderBtn = $('cancelOrder');
const successPanel = $('successPanel');
const successText = $('successText');
const ordersList = $('ordersList');

let config = null;
let quantity = 1;
let currentOrder = null;
let pollTimer = null;
let tickTimer = null;
let selectedNetwork = null;

const STATUS_TEXT = { pending: '待支付', paid: '已支付', expired: '已过期', cancelled: '已取消' };

function showMessage(text, ok = false) {
  payMessage.hidden = !text;
  payMessage.textContent = text || '';
  payMessage.classList.toggle('ok', ok);
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  document.body.append(area);
  area.select();
  document.execCommand('copy');
  area.remove();
}

async function loadConfig() {
  config = await fetch('/api/pay/config').then(r => r.json());
  unitPriceEl.textContent = config.pricePerUse;
  document.getElementById('priceLine').textContent = `${config.pricePerUse} USDT = 1 次 · 失败不扣次数，自动退回`;
  document.getElementById('ttlMinutes').textContent = config.orderTtlMinutes;
  renderNetworks();
  if (!config.configured) {
    configWarning.hidden = false;
    createBtn.disabled = true;
    createBtn.textContent = '支付通道未配置';
  }
  if (config.mock) mockPayBtn.hidden = false;
  if (!config.mock && !config.autoConfirm) confirmHint.hidden = false;
  backLink.hidden = !config.paid;
  renderTotal();
}

function renderNetworks() {
  const networks = Array.isArray(config?.networks) ? config.networks : [];
  if (!networks.length) {
    networkOptions.innerHTML = '<p class="muted">暂无可用网络</p>';
    selectedNetwork = null;
    return;
  }
  selectedNetwork = networks.find(item => item.code === selectedNetwork?.code) || networks[0];
  networkOptions.innerHTML = '';
  for (const network of networks) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `network-option${network.code === selectedNetwork.code ? ' active' : ''}`;
    button.dataset.network = network.code;
    button.innerHTML = `<strong>${config.coin}-${network.label}</strong><span>手续费：${network.fee ? `${network.fee} USDT` : '—'}</span>`;
    button.addEventListener('click', () => {
      if (currentOrder) return;
      selectedNetwork = network;
      renderNetworks();
      updateNetworkLabels();
    });
    networkOptions.append(button);
  }
  updateNetworkLabels();
}

function updateNetworkLabels() {
  if (!selectedNetwork) return;
  const label = `${config.coin}-${selectedNetwork.label}`;
  networkHint.textContent = label;
  stepNetworkEl.textContent = label;
  if (!currentOrder) payNetworkEl.textContent = `${config.coin} · ${selectedNetwork.label}`;
}

async function loadStatus() {
  const status = await fetch('/api/pay/status').then(r => r.json());
  renderOrders(status.orders || []);
}

function renderTotal() {
  if (!config) return;
  totalAmountEl.textContent = (quantity * config.pricePerUse).toFixed(2);
}

function renderOrders(orders) {
  if (!orders.length) {
    ordersList.innerHTML = '<p class="muted">暂无订单</p>';
    return;
  }
  ordersList.innerHTML = '';
  for (const order of orders) {
    const item = document.createElement('div');
    item.className = 'order-item';
    const time = new Date(order.createdAt).toLocaleString('zh-CN', { hour12: false });
    item.innerHTML = `
      <div>
        <div><b>${order.amount} USDT</b> · ${order.quantity} 次</div>
        <div class="order-meta">${order.id} · ${time}</div>
      </div>
      <div class="order-actions">
        ${order.status === 'pending' ? `<button class="mini danger" data-cancel-order="${order.id}">取消订单</button>` : ''}
        <span class="order-status ${order.status}">${STATUS_TEXT[order.status] || order.status}</span>
      </div>
    `;
    ordersList.append(item);
  }
}

qtyOptions.addEventListener('click', event => {
  const button = event.target.closest('.qty-option');
  if (!button) return;
  for (const item of qtyOptions.querySelectorAll('.qty-option')) {
    item.classList.toggle('active', item === button);
  }
  if (button.dataset.qty === 'custom') {
    customQtyInput.value = quantity;
    customQtyWrap.hidden = false;
    customQtyInput.focus();
    customQtyInput.select();
    quantity = clampQuantity(customQtyInput.value);
  } else {
    customQtyWrap.hidden = true;
    quantity = Number(button.dataset.qty) || 1;
  }
  renderTotal();
});

function clampQuantity(value) {
  const n = Math.floor(Number(value) || 1);
  return Math.max(1, Math.min(100, n));
}

customQtyInput.addEventListener('input', () => {
  quantity = clampQuantity(customQtyInput.value);
  renderTotal();
});

customQtyInput.addEventListener('blur', () => {
  customQtyInput.value = clampQuantity(customQtyInput.value);
  quantity = clampQuantity(customQtyInput.value);
  renderTotal();
});

createBtn.addEventListener('click', async () => {
  if (!config?.configured) return;
  createBtn.disabled = true;
  createBtn.textContent = '生成中…';
  try {
    const response = await fetch('/api/pay/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quantity, network: selectedNetwork?.code || '' })
    });
    const order = await response.json();
    if (!response.ok) throw new Error(order.message || '创建订单失败');
    showPayment(order);
    await loadStatus();
  } catch (error) {
    showMessage(error.message || '创建订单失败');
  } finally {
    createBtn.disabled = false;
    createBtn.textContent = '生成支付订单';
  }
});

function showPayment(order) {
  currentOrder = order;
  successPanel.hidden = true;
  paymentPanel.hidden = false;
  orderNoEl.textContent = order.id;
  qrImage.src = order.qr || '';
  payAmountEl.textContent = order.amount;
  payNetworkEl.textContent = `${order.coin} · ${order.networkLabel || order.network}`;
  payAddressEl.textContent = order.address;
  stepAmountEl.textContent = `${order.amount} USDT`;
  txidInput.value = '';
  showMessage('');
  startCountdown(order.expiresAt);
  startPolling(order.id);
  paymentPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function startPolling(orderId) {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try {
      const order = await fetch(`/api/pay/orders/${encodeURIComponent(orderId)}`).then(r => r.json());
      if (order.status === 'paid') {
        clearInterval(pollTimer);
        clearInterval(tickTimer);
        onPaid(order);
      } else if (order.status === 'expired') {
        countdownEl.textContent = '已过期';
        clearInterval(pollTimer);
      }
    } catch {}
  }, 5000);
}

function startCountdown(expiresAt) {
  clearInterval(tickTimer);
  const render = () => {
    const left = Math.max(0, expiresAt - Date.now());
    const minutes = String(Math.floor(left / 60000)).padStart(2, '0');
    const seconds = String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
    countdownEl.textContent = left ? `${minutes}:${seconds}` : '已过期';
  };
  render();
  tickTimer = setInterval(render, 1000);
}

function onPaid(order) {
  paymentPanel.hidden = true;
  successPanel.hidden = false;
  successText.textContent = `已到账 ${order.quantity} 次，正在进入操作页…`;
  setTimeout(() => { location.href = '/'; }, 1600);
}

copyAddressBtn.addEventListener('click', async () => {
  if (!payAddressEl.textContent) return;
  try {
    await copyText(payAddressEl.textContent);
    copyAddressBtn.textContent = '已复制';
    setTimeout(() => { copyAddressBtn.textContent = '复制地址'; }, 1200);
  } catch {}
});

verifyBtn.addEventListener('click', async () => {
  if (!currentOrder) return;
  const txId = txidInput.value.trim();
  if (!txId) {
    showMessage('请先粘贴交易哈希 TxID');
    return;
  }
  verifyBtn.disabled = true;
  verifyBtn.textContent = '验证中…';
  showMessage('');
  try {
    const response = await fetch(`/api/pay/orders/${encodeURIComponent(currentOrder.id)}/txid`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ txId })
    });
    const order = await response.json();
    if (!response.ok) throw new Error(order.message || '验证失败');
    if (order.status === 'paid') onPaid(order);
    else showMessage('订单尚未支付', false);
  } catch (error) {
    showMessage(error.message || '验证失败');
  } finally {
    verifyBtn.disabled = false;
    verifyBtn.textContent = '验证 TxID';
  }
});

async function cancelPendingOrder(orderId) {
  if (!orderId) return;
  if (!window.confirm('确定要取消这个订单吗？取消后该订单的金额将不再自动匹配。')) return;
  try {
    const response = await fetch(`/api/pay/orders/${encodeURIComponent(orderId)}/cancel`, { method: 'POST' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || '取消订单失败');
    if (currentOrder?.id === orderId) {
      clearInterval(pollTimer);
      clearInterval(tickTimer);
      currentOrder = null;
      paymentPanel.hidden = true;
    }
    await loadStatus();
  } catch (error) {
    alert(error.message || '取消订单失败');
  }
}

cancelOrderBtn.addEventListener('click', () => {
  if (currentOrder) cancelPendingOrder(currentOrder.id);
});

ordersList.addEventListener('click', event => {
  const button = event.target.closest('[data-cancel-order]');
  if (button) cancelPendingOrder(button.dataset.cancelOrder);
});

mockPayBtn.addEventListener('click', async () => {
  if (!currentOrder) return;
  const response = await fetch(`/api/pay/orders/${encodeURIComponent(currentOrder.id)}/mock-pay`, { method: 'POST' });
  const order = await response.json();
  if (response.ok && order.status === 'paid') onPaid(order);
  else showMessage(order.message || '模拟支付失败');
});

(async () => {
  try {
    await loadConfig();
    await loadStatus();
  } catch (error) {
    showMessage('页面加载失败：' + (error.message || error));
  }
})();
