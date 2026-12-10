const $ = id => document.getElementById(id);

const setupView = $('setupView');
const setupPassword = $('setupPassword');
const setupConfirm = $('setupConfirm');
const setupBtn = $('setupBtn');
const setupMessage = $('setupMessage');
const loginView = $('loginView');
const dashboardView = $('dashboardView');
const passwordInput = $('password');
const loginBtn = $('loginBtn');
const loginMessage = $('loginMessage');
const statsEl = $('stats');
const ordersTable = $('ordersTable');
const depositsTable = $('depositsTable');
const authLinksTable = $('authLinksTable');
const linkName = $('linkName');
const linkSlots = $('linkSlots');
const linkHours = $('linkHours');
const createLinkBtn = $('createLink');
const linkMessage = $('linkMessage');
const payCoin = $('payCoin');
const networkRowsEl = $('networkRows');
const payPrice = $('payPrice');
const payTtl = $('payTtl');
const payApiKey = $('payApiKey');
const payApiSecret = $('payApiSecret');
const payMock = $('payMock');
const clearApiSecret = $('clearApiSecret');
const savePaymentBtn = $('savePayment');
const paymentStatus = $('paymentStatus');
const paymentMessage = $('paymentMessage');

function showMessage(el, text, ok = false) {
  el.hidden = !text;
  el.textContent = text || '';
  el.classList.toggle('ok', ok);
}

function fmtTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

function fmtUsdt(value) {
  return Number(value || 0).toFixed(2);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  if (response.status === 401 && !path.includes('/login')) {
    showLogin();
    throw new Error('未登录');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || '请求失败');
  return data;
}

function showSetup() {
  dashboardView.hidden = true;
  loginView.hidden = true;
  setupView.hidden = false;
}

function showLogin() {
  dashboardView.hidden = true;
  setupView.hidden = true;
  loginView.hidden = false;
}

function showDashboard() {
  setupView.hidden = true;
  loginView.hidden = true;
  dashboardView.hidden = false;
}

async function login() {
  loginBtn.disabled = true;
  showMessage(loginMessage, '');
  try {
    await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: passwordInput.value }) });
    passwordInput.value = '';
    showDashboard();
    await refreshAll();
  } catch (error) {
    showMessage(loginMessage, error.message || '登录失败');
  } finally {
    loginBtn.disabled = false;
  }
}

loginBtn.addEventListener('click', login);
passwordInput.addEventListener('keydown', event => { if (event.key === 'Enter') login(); });

async function setupAdmin() {
  setupBtn.disabled = true;
  showMessage(setupMessage, '');
  try {
    await api('/api/admin/setup', {
      method: 'POST',
      body: JSON.stringify({ password: setupPassword.value, confirmPassword: setupConfirm.value })
    });
    setupPassword.value = '';
    setupConfirm.value = '';
    showDashboard();
    await refreshAll();
  } catch (error) {
    showMessage(setupMessage, error.message || '设置失败');
    if (/已设置/.test(error.message || '')) showLogin();
  } finally {
    setupBtn.disabled = false;
  }
}

setupBtn.addEventListener('click', setupAdmin);
setupConfirm.addEventListener('keydown', event => { if (event.key === 'Enter') setupAdmin(); });
$('logoutBtn').addEventListener('click', async () => {
  try { await api('/api/admin/logout', { method: 'POST' }); } catch {}
  showLogin();
});

async function loadOverview() {
  const data = await api('/api/admin/overview');
  statsEl.innerHTML = `
    <div class="stat-card"><div class="label">今日收入</div><div class="value">${fmtUsdt(data.todayUsdt)} <small>USDT</small></div></div>
    <div class="stat-card"><div class="label">累计收入</div><div class="value">${fmtUsdt(data.totalUsdt)} <small>USDT</small></div></div>
    <div class="stat-card"><div class="label">已付订单</div><div class="value">${data.paidOrders}</div></div>
    <div class="stat-card"><div class="label">待付订单</div><div class="value">${data.pendingOrders}</div></div>
  `;
  $('adminHint').textContent = data.payment.configured
    ? `支付通道：${data.payment.coin}-${data.payment.network === 'TRX' ? 'TRC20' : data.payment.network}${data.payment.mock ? '（测试模式）' : ''}`
    : '支付通道未配置';
}

const ORDER_STATUS = { paid: '已支付', pending: '待支付', expired: '已过期', cancelled: '已取消' };

async function loadOrders() {
  const status = $('orderStatusFilter').value;
  const data = await api(`/api/admin/orders?status=${encodeURIComponent(status)}&limit=200`);
  const rows = data.orders || [];
  ordersTable.innerHTML = `
    <thead><tr>
      <th>订单号</th><th>数量</th><th>金额 (USDT)</th><th>状态</th><th>创建时间</th><th>支付时间</th><th>TxID</th><th>操作</th>
    </tr></thead>
    <tbody>${rows.map(order => `
      <tr>
        <td class="mono">${order.id}</td>
        <td>${order.quantity}</td>
        <td>${order.amount}</td>
        <td><span class="badge-status ${order.status}">${ORDER_STATUS[order.status] || order.status}</span></td>
        <td>${fmtTime(order.created_at)}</td>
        <td>${fmtTime(order.paid_at)}</td>
        <td class="mono">${order.tx_id ? String(order.tx_id).slice(0, 18) + (String(order.tx_id).length > 18 ? '…' : '') : '—'}</td>
        <td>
          ${order.status !== 'paid' ? `<button class="tiny good" data-action="approve" data-id="${order.id}">补单</button>` : ''}
          ${order.status === 'pending' ? `<button class="tiny danger" data-action="cancel" data-id="${order.id}">取消</button>` : ''}
          ${order.status !== 'paid' ? `<button class="tiny danger" data-action="delete" data-id="${order.id}">删除</button>` : ''}
        </td>
      </tr>`).join('') || '<tr><td colspan="8" class="muted">暂无订单</td></tr>'}
    </tbody>`;
}

const LINK_STATUS = { active: '可用', expired: '已过期', deleted: '已删除' };

async function loadAuthLinks() {
  const data = await api('/api/admin/auth-links');
  const rows = data.links || [];
  authLinksTable.innerHTML = `
    <thead><tr>
      <th>备注</th><th>可开槽位</th><th>有效期至</th><th>状态</th><th>链接</th><th>操作</th>
    </tr></thead>
    <tbody>${rows.map(link => `
      <tr>
        <td>${escapeAttr(link.name) || '—'}</td>
        <td>${link.slots}</td>
        <td>${fmtTime(link.expiresAt)}</td>
        <td><span class="badge-status ${link.status}">${LINK_STATUS[link.status] || link.status}</span></td>
        <td>
          ${link.status === 'deleted' ? '—' : `<div class="link-cell">
            <input class="link-url" readonly value="${escapeAttr(link.url)}" />
            <button class="tiny" data-copy-link="${escapeAttr(link.url)}">复制</button>
          </div>`}
        </td>
        <td>${link.status === 'deleted' ? '' : `<button class="tiny danger" data-delete-link="${link.id}">删除</button>`}</td>
      </tr>`).join('') || '<tr><td colspan="6" class="muted">暂无授权链接</td></tr>'}
    </tbody>`;
}

async function createAuthLink() {
  createLinkBtn.disabled = true;
  showMessage(linkMessage, '');
  try {
    const data = await api('/api/admin/auth-links', {
      method: 'POST',
      body: JSON.stringify({
        name: linkName.value.trim(),
        slots: Number(linkSlots.value),
        hours: Number(linkHours.value)
      })
    });
    linkName.value = '';
    showMessage(linkMessage, `已生成链接：${data.link.url}`, true);
    await loadAuthLinks();
  } catch (error) {
    showMessage(linkMessage, error.message || '生成失败');
  } finally {
    createLinkBtn.disabled = false;
  }
}

createLinkBtn.addEventListener('click', createAuthLink);

authLinksTable.addEventListener('click', async event => {
  const copyButton = event.target.closest('[data-copy-link]');
  if (copyButton) {
    try {
      await navigator.clipboard.writeText(copyButton.dataset.copyLink);
      copyButton.textContent = '已复制';
      setTimeout(() => { copyButton.textContent = '复制'; }, 1200);
    } catch {
      const input = copyButton.parentElement.querySelector('.link-url');
      input?.select();
    }
    return;
  }
  const deleteButton = event.target.closest('[data-delete-link]');
  if (!deleteButton) return;
  if (!window.confirm('删除后该授权链接立即失效，用户会被踢出，确定删除吗？')) return;
  try {
    await api(`/api/admin/auth-links/${deleteButton.dataset.deleteLink}`, { method: 'DELETE' });
    await loadAuthLinks();
  } catch (error) {
    alert(error.message);
  }
});

async function loadDeposits() {
  const data = await api('/api/admin/deposits');
  const rows = data.deposits || [];
  depositsTable.innerHTML = `
    <thead><tr><th>TxID</th><th>币种</th><th>网络</th><th>金额</th><th>状态</th><th>入账时间</th></tr></thead>
    <tbody>${rows.map(dep => `
      <tr>
        <td class="mono">${dep.tx_id}</td>
        <td>${dep.coin}</td>
        <td>${dep.network}</td>
        <td>${dep.amount}</td>
        <td>${dep.status}</td>
        <td>${fmtTime(dep.insert_time)}</td>
      </tr>`).join('') || '<tr><td colspan="6" class="muted">没有未匹配的充值</td></tr>'}
    </tbody>`;
}

function escapeAttr(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

function renderNetworkRows(networks) {
  const list = Array.isArray(networks) && networks.length ? networks : [
    { code: 'TRX', label: 'TRC20', enabled: false, address: '', fee: '' },
    { code: 'BSC', label: 'BEP20', enabled: false, address: '', fee: '' },
    { code: 'MATIC', label: 'Polygon', enabled: false, address: '', fee: '' },
    { code: 'ETH', label: 'ERC20', enabled: false, address: '', fee: '' }
  ];
  networkRowsEl.innerHTML = list.map(net => `
    <div class="network-row" data-code="${escapeAttr(net.code)}" data-label="${escapeAttr(net.label)}">
      <label class="checkline"><input type="checkbox" class="net-enabled" ${net.enabled ? 'checked' : ''} /> ${escapeAttr(net.label)}</label>
      <code class="net-code">${escapeAttr(net.code)}</code>
      <input class="net-address" type="text" placeholder="${escapeAttr(net.label)} 收款地址" value="${escapeAttr(net.address)}" spellcheck="false" />
      <input class="net-fee" type="text" placeholder="手续费（仅后台显示）" value="${escapeAttr(net.fee)}" spellcheck="false" />
    </div>`).join('');
}

function paymentStatusText(settings) {
  if (settings.mock) return '当前：测试模式（模拟支付）';
  if (settings.autoConfirm) return '当前：自动确认到账';
  if ((settings.networks || []).some(network => network.enabled && network.address)) return '当前：仅收款地址（人工补单）';
  return '当前：未配置';
}

async function loadPaymentSettings() {
  const data = await api('/api/admin/payment-settings');
  const settings = data.settings;
  payCoin.value = settings.coin || 'USDT';
  payPrice.value = settings.pricePerUse;
  payTtl.value = settings.orderTtlMinutes;
  payMock.checked = settings.mock;
  clearApiSecret.checked = false;
  renderNetworkRows(settings.networks);
  payApiKey.value = '';
  payApiKey.placeholder = settings.hasApiKey ? `已配置：${settings.apiKeyMasked}（留空不修改）` : '只开「允许读取」权限';
  payApiSecret.value = '';
  payApiSecret.placeholder = settings.hasApiSecret ? '已保存 Secret，留空不修改' : '填写 API Secret';
  paymentStatus.textContent = paymentStatusText(settings);
}

async function savePaymentSettings() {
  savePaymentBtn.disabled = true;
  showMessage(paymentMessage, '');
  try {
    const networks = [...networkRowsEl.querySelectorAll('.network-row')].map(row => ({
      code: row.dataset.code,
      label: row.dataset.label,
      enabled: row.querySelector('.net-enabled').checked,
      address: row.querySelector('.net-address').value.trim(),
      fee: row.querySelector('.net-fee').value.trim()
    }));
    const body = {
      coin: payCoin.value,
      pricePerUse: Number(payPrice.value),
      orderTtlMinutes: Number(payTtl.value),
      mock: payMock.checked,
      networks
    };
    if (payApiKey.value.trim()) body.apiKey = payApiKey.value.trim();
    if (payApiSecret.value.trim()) body.apiSecret = payApiSecret.value.trim();
    if (clearApiSecret.checked) body.clearApiSecret = true;
    const data = await api('/api/admin/payment-settings', { method: 'POST', body: JSON.stringify(body) });
    showMessage(paymentMessage, '已保存，支付页即时生效', true);
    const settings = data.settings;
    renderNetworkRows(settings.networks);
    paymentStatus.textContent = paymentStatusText(settings);
    payApiKey.placeholder = settings.hasApiKey ? `已配置：${settings.apiKeyMasked}（留空不修改）` : '只开「允许读取」权限';
    payApiSecret.placeholder = settings.hasApiSecret ? '已保存 Secret，留空不修改' : '填写 API Secret';
    payApiKey.value = '';
    payApiSecret.value = '';
    clearApiSecret.checked = false;
  } catch (error) {
    showMessage(paymentMessage, error.message || '保存失败');
  } finally {
    savePaymentBtn.disabled = false;
  }
}

savePaymentBtn.addEventListener('click', savePaymentSettings);

async function refreshAll() {
  try {
    await loadOverview();
    await loadOrders();
    await loadDeposits();
    await loadAuthLinks();
    await loadPaymentSettings();
  } catch (error) {
    if (error.message !== '未登录') console.error(error);
  }
}

ordersTable.addEventListener('click', async event => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const { action, id } = button.dataset;
  try {
    if (action === 'delete') {
      if (!window.confirm(`确定要删除订单 ${id} 吗？删除后不可恢复。`)) return;
      if (!window.confirm('再次确认：真的要删除这个订单吗？此操作不可撤销。')) return;
      await api(`/api/admin/orders/${id}`, { method: 'DELETE' });
    }
    if (action === 'approve') await api(`/api/admin/orders/${id}/approve`, { method: 'POST', body: JSON.stringify({}) });
    if (action === 'cancel') await api(`/api/admin/orders/${id}/cancel`, { method: 'POST', body: JSON.stringify({}) });
    await loadOverview();
    await loadOrders();
  } catch (error) {
    alert(error.message);
  }
});

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    for (const item of document.querySelectorAll('.tab')) item.classList.toggle('active', item === tab);
    for (const panel of document.querySelectorAll('.tab-panel')) panel.hidden = true;
    $('tab-' + tab.dataset.tab).hidden = false;
    if (tab.dataset.tab === 'payment') loadPaymentSettings().catch(error => showMessage(paymentMessage, error.message));
    if (tab.dataset.tab === 'authlinks') loadAuthLinks().catch(error => showMessage(linkMessage, error.message));
  });
}

$('refreshOrders').addEventListener('click', loadOrders);
$('orderStatusFilter').addEventListener('change', loadOrders);
$('refreshDeposits').addEventListener('click', loadDeposits);

(async () => {
  try {
    const status = await api('/api/admin/status');
    if (status.loggedIn) {
      showDashboard();
      await refreshAll();
    } else if (status.configured) {
      showLogin();
    } else {
      showSetup();
    }
  } catch {
    showLogin();
  }
})();
