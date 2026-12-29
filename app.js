'use strict';

const PARTS = ['input', 'output', 'cache_read', 'cache_write'];
const PART_LABELS = { input: '输入', output: '输出', cache_read: '缓存读取', cache_write: '缓存写入' };
const VENDOR_LABELS = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', deepseek: 'DeepSeek',
  moonshot: 'Moonshot', minimax: 'MiniMax', xai: 'xAI', zai: 'Z.ai', meta: 'Meta', amazon: 'Amazon',
};
const DEFAULT_STATE = {
  sortKey: 'input', sortDirection: 'asc', platform: 'api', region: 'global', tier: 'base',
  vendor: 'all', query: '', includeLegacy: false, visible: 30,
};

const state = { ...DEFAULT_STATE };
const elements = {};
const expandedRows = new Set();
let priceRows = [];
let toastTimer = null;

function byId(id) { return document.getElementById(id); }
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
  })[character]);
}

function parseCsv(text) {
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') { field += '"'; index += 1; }
        else quoted = false;
      } else field += character;
      continue;
    }
    if (character === '"' && field === '') quoted = true;
    else if (character === ',') { record.push(field); field = ''; }
    else if (character === '\n' || character === '\r') {
      if (character === '\r' && text[index + 1] === '\n') index += 1;
      record.push(field);
      if (record.some((value) => value !== '')) records.push(record);
      record = [];
      field = '';
    } else field += character;
  }
  if (field !== '' || record.length) { record.push(field); records.push(record); }
  const headers = records.shift();
  if (!headers || headers.length !== 28 || headers[0] !== 'format_version') throw new Error('CSV 表头不符合固定 28 列契约。');
  return records.map((values) => {
    if (values.length !== headers.length) throw new Error('CSV 存在列数不一致的记录。');
    return Object.fromEntries(headers.map((header, index) => [header, values[index]]));
  });
}

function formatPrice(value) {
  if (value === null || !Number.isFinite(value)) return '—';
  return `$${new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 }).format(value)}`;
}

function partPrice(row, part) {
  const mode = row[`${part}_mode`];
  const rawValue = row[`${part}_usd_per_million`];
  if (mode === 'same_as_input') {
    const input = partPrice(row, 'input');
    return { value: input.value, mode, note: '随输入' };
  }
  if (mode === 'fixed' && rawValue !== '' && Number.isFinite(Number(rawValue))) {
    const value = Number(rawValue);
    return { value, mode, note: value === 0 ? '免费' : '' };
  }
  return { value: null, mode, note: '' };
}

function safeExternalUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : '#';
  } catch { return '#'; }
}

function matchesTier(row) {
  if (state.tier === 'all') return true;
  if (state.tier === 'base') return row.tier === 'standard' || row.tier === 'peak';
  if (state.tier === 'fast') return row.tier === 'fast';
  if (state.tier === 'long') return row.tier.includes('long') || row.tier.endsWith('context');
  return true;
}

function filteredRows() {
  const query = state.query.trim().toLocaleLowerCase();
  return priceRows.filter((row) => {
    if (state.region !== 'all' && row.region !== state.region) return false;
    if (state.platform === 'api' && row.product === 'cursor') return false;
    if (state.platform === 'cursor' && row.product !== 'cursor') return false;
    if (!state.includeLegacy && row.lifecycle !== 'current') return false;
    if (state.vendor !== 'all' && row.vendor !== state.vendor) return false;
    if (!matchesTier(row)) return false;
    if (query && !`${row.display_name} ${row.model} ${row.vendor} ${row.aliases}`.toLocaleLowerCase().includes(query)) return false;
    return true;
  });
}

function comparedEntries() {
  return filteredRows().map((row) => ({ row, sortValue: partPrice(row, state.sortKey).value })).sort((left, right) => {
    if (left.sortValue === null && right.sortValue !== null) return 1;
    if (left.sortValue !== null && right.sortValue === null) return -1;
    if (left.sortValue !== null && right.sortValue !== null) {
      const difference = state.sortDirection === 'asc' ? left.sortValue - right.sortValue : right.sortValue - left.sortValue;
      if (difference) return difference;
    }
    return left.row.model.localeCompare(right.row.model) || left.row.product.localeCompare(right.row.product) || left.row.tier.localeCompare(right.row.tier);
  });
}

function syncSortHeaders() {
  document.querySelectorAll('[data-sort-key]').forEach((button) => {
    const header = button.closest('th');
    if (button.dataset.sortKey === state.sortKey) header.setAttribute('aria-sort', state.sortDirection === 'asc' ? 'ascending' : 'descending');
    else header.removeAttribute('aria-sort');
  });
}

function syncControls() {
  elements.search.value = state.query;
  elements.platform.value = state.platform;
  elements.region.value = state.region;
  elements.tier.value = state.tier;
  elements.vendor.value = state.vendor;
  elements.legacy.checked = state.includeLegacy;
  syncSortHeaders();
}

function unitCell(row, part) {
  const resolved = partPrice(row, part);
  if (resolved.value === null) return '<span class="unpriced">未公布</span>';
  const notes = [];
  if (resolved.mode === 'same_as_input') notes.push('随输入');
  if (resolved.value === 0) notes.push('免费');
  return `<span class="unit-value">${formatPrice(resolved.value)}</span>${notes.length ? `<span class="unit-note">${notes.join(' · ')}</span>` : ''}`;
}

function thresholdLabel(value) {
  const number = Number(value);
  return number % 1000 === 0 ? `${number / 1000}k` : new Intl.NumberFormat('zh-CN').format(number);
}

function longContextCell(row) {
  if (row.long_context_target_price_id) return `&gt;${thresholdLabel(row.long_context_above)}<span class="unit-note">整请求换档</span>`;
  if (row.tier.includes('long') || row.tier.endsWith('context')) return '<span class="unit-note">目标 / 独立档</span>';
  return '—';
}

function priceDetails(row) {
  const lines = PARTS.map((part) => {
    const price = partPrice(row, part);
    return `<div class="formula-line"><span>${PART_LABELS[part]}</span><strong>${price.value === null ? '未公布' : formatPrice(price.value)}</strong><span>${price.note}</span></div>`;
  }).join('');
  return `<section class="detail-section"><h3>单价 / M</h3><div class="formula-list">${lines}</div></section>`;
}

function identityDetails(row) {
  const aliases = row.aliases ? row.aliases.split('|').filter(Boolean) : [];
  const longContextText = row.long_context_target_price_id
    ? `输入 > ${row.long_context_above} Token 时，整请求切换至 ${row.long_context_target_price_id}；等于门槛不换档。`
    : '无换档规则。';
  return `<section class="detail-section">
    <h3>详情</h3>
    <dl class="fact-list">
      <dt>price_id</dt><dd>${escapeHtml(row.price_id)}</dd>
      <dt>产品 / 区域</dt><dd>${escapeHtml(row.product)} / ${escapeHtml(row.region)}</dd>
      <dt>档位</dt><dd>${escapeHtml(row.tier)}</dd>
      <dt>生命周期</dt><dd>${row.lifecycle === 'current' ? '当前型号' : '历史 / 已弃用'}</dd>
      <dt>有效期</dt><dd>${escapeHtml(row.valid_from || '未填')} → ${escapeHtml(row.valid_to || '未填')}</dd>
      <dt>核查 / 修订</dt><dd>${escapeHtml(row.checked_at)} / ${escapeHtml(row.card_revision)}</dd>
    </dl>
    <p class="detail-note long-note">${escapeHtml(longContextText)}</p>
    <h3>匹配键</h3>
    ${aliases.length ? `<div class="alias-list">${aliases.map((alias) => `<code>${escapeHtml(alias)}</code>`).join('')}</div>` : '<p class="detail-note">无额外匹配键。</p>'}
  </section>`;
}

function sourceDetails(row) {
  return `<section class="detail-section">
    <h3>备注</h3>
    <p class="detail-note">${escapeHtml(row.note || '无额外备注。')}</p>
    <dl class="fact-list"><dt>来源类型</dt><dd>${escapeHtml(row.source_kind)} / ${escapeHtml(row.source_page_role)}</dd><dt>实际核查</dt><dd>${escapeHtml(row.checked_at)}</dd></dl>
    <div class="detail-actions"><a class="button button-primary" href="${escapeHtml(safeExternalUrl(row.source_url))}" target="_blank" rel="noreferrer">官方来源 ↗</a><button class="button button-secondary" type="button" data-copy-model="${escapeHtml(row.model)}">复制 ID</button></div>
  </section>`;
}

function detailRow(row) {
  return `<tr class="inline-detail"><td colspan="10"><div class="detail-wrap">${priceDetails(row)}${identityDetails(row)}${sourceDetails(row)}</div></td></tr>`;
}

function render() {
  const entries = comparedEntries();
  const visibleEntries = entries.slice(0, state.visible);
  const nullCount = entries.filter((entry) => entry.sortValue === null).length;
  elements.loading.hidden = true;
  elements.error.hidden = true;
  elements.boardTitle.textContent = `${PART_LABELS[state.sortKey]}天梯`;
  elements.resultCount.textContent = `${entries.length} 条`;
  elements.empty.hidden = entries.length !== 0;
  elements.comparison.hidden = entries.length === 0;
  syncSortHeaders();

  const numeric = entries.filter((entry) => entry.sortValue !== null);
  if (numeric.length) {
    const leader = numeric[0];
    elements.summary.textContent = `${state.sortDirection === 'asc' ? '最低' : '最高'} ${formatPrice(leader.sortValue)}`;
  } else elements.summary.textContent = '无定价';

  if (!entries.length) {
    elements.body.innerHTML = '';
    elements.listFooter.hidden = true;
    elements.unpricedNote.hidden = true;
    return;
  }

  elements.body.innerHTML = visibleEntries.map((entry, index) => {
    const { row, sortValue } = entry;
    const expanded = expandedRows.has(row.price_id);
    const rank = sortValue === null ? '—' : String(index + 1).padStart(2, '0');
    const legacy = row.lifecycle === 'legacy' ? '<span class="lifecycle-label">历史</span>' : '';
    return `<tr class="model-row ${expanded ? 'is-expanded' : ''} ${sortValue !== null && index < 3 ? 'top-three' : ''}" data-price-id="${escapeHtml(row.price_id)}">
      <td class="cell-rank">${rank}</td>
      <td class="cell-model"><span class="model-name">${escapeHtml(row.display_name || row.model)}${legacy}</span><span class="model-meta">${escapeHtml(VENDOR_LABELS[row.vendor] || row.vendor)} · ${escapeHtml(row.model)}</span></td>
      <td class="cell-unit${state.sortKey === 'input' ? ' is-sort-column' : ''}" data-part="input" data-label="输入 / M">${unitCell(row, 'input')}</td>
      <td class="cell-unit${state.sortKey === 'output' ? ' is-sort-column' : ''}" data-part="output" data-label="输出 / M">${unitCell(row, 'output')}</td>
      <td class="cell-unit${state.sortKey === 'cache_read' ? ' is-sort-column' : ''}" data-part="cache_read" data-label="缓存读 / M">${unitCell(row, 'cache_read')}</td>
      <td class="cell-unit${state.sortKey === 'cache_write' ? ' is-sort-column' : ''}" data-part="cache_write" data-label="缓存写 / M">${unitCell(row, 'cache_write')}</td>
      <td class="cell-product" data-label="产品"><strong>${escapeHtml(row.product)}</strong><span>${escapeHtml(row.region)} · ${escapeHtml(row.tier)}</span></td>
      <td class="cell-long" data-label="长档">${longContextCell(row)}</td>
      <td class="cell-date" data-label="核查">${escapeHtml(row.checked_at)}</td>
      <td class="cell-expand"><button class="expand-button" type="button" data-expand-id="${escapeHtml(row.price_id)}" aria-expanded="${expanded}" aria-label="${expanded ? '收起' : '展开'} ${escapeHtml(row.display_name || row.model)} 详情">${expanded ? '收起' : '详情'}</button></td>
    </tr>${expanded ? detailRow(row) : ''}`;
  }).join('');

  elements.listFooter.hidden = false;
  elements.listPosition.textContent = `显示 ${Math.min(state.visible, entries.length)} / ${entries.length} 条`;
  elements.loadMore.hidden = state.visible >= entries.length;
  elements.loadMore.textContent = `再显示 ${Math.min(30, entries.length - state.visible)} 个`;
  elements.unpricedNote.hidden = nullCount === 0;
  elements.unpricedNote.textContent = nullCount ? `${nullCount} 条未定价，已置底` : '';
}

function renderError(message) {
  elements.loading.hidden = true;
  elements.comparison.hidden = true;
  elements.listFooter.hidden = true;
  elements.empty.hidden = true;
  elements.unpricedNote.hidden = true;
  elements.error.hidden = false;
  elements.errorMessage.textContent = message;
  elements.resultCount.textContent = '价卡加载失败';
}

function showLoading() {
  elements.loading.hidden = false;
  elements.error.hidden = true;
  elements.empty.hidden = true;
  elements.comparison.hidden = true;
  elements.listFooter.hidden = true;
  elements.resultCount.textContent = '正在读取价卡…';
}

async function loadPriceCard() {
  showLoading();
  try {
    const response = await fetch('price-card.csv', { cache: 'no-cache' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    priceRows = parseCsv(await response.text());
    if (!priceRows.length) throw new Error('CSV 中没有价格记录。');
    elements.revision.textContent = `REV ${priceRows[0].card_revision}`;
    populateVendors();
    render();
  } catch (error) {
    renderError(`无法读取 price-card.csv（${error.message}）。请检查网络或文件是否存在，然后重试。`);
  }
}

function populateVendors() {
  const vendors = [...new Set(priceRows.map((row) => row.vendor))].sort((left, right) => (VENDOR_LABELS[left] || left).localeCompare(VENDOR_LABELS[right] || right));
  elements.vendor.innerHTML = '<option value="all">全部厂商</option>' + vendors.map((vendor) => `<option value="${escapeHtml(vendor)}">${escapeHtml(VENDOR_LABELS[vendor] || vendor)}</option>`).join('');
  if (!vendors.includes(state.vendor)) state.vendor = 'all';
  elements.vendor.value = state.vendor;
}

function updateState(patch) {
  Object.assign(state, patch, { visible: 30 });
  syncControls();
  render();
}

function resetFilters() {
  Object.assign(state, DEFAULT_STATE);
  expandedRows.clear();
  syncControls();
  render();
}

function showToast(message) {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.hidden = false;
  toastTimer = setTimeout(() => { elements.toast.hidden = true; }, 2400);
}

function currentViewUrl() {
  const url = new URL(window.location.href);
  url.search = '';
  url.searchParams.set('sort', state.sortKey);
  url.searchParams.set('dir', state.sortDirection);
  url.searchParams.set('platform', state.platform);
  url.searchParams.set('region', state.region);
  url.searchParams.set('tier', state.tier);
  url.searchParams.set('vendor', state.vendor);
  if (state.query) url.searchParams.set('q', state.query);
  if (state.includeLegacy) url.searchParams.set('legacy', '1');
  url.hash = 'leaderboard';
  return url.href;
}

function readViewFromUrl() {
  const params = new URLSearchParams(window.location.search);
  if (PARTS.includes(params.get('sort'))) state.sortKey = params.get('sort');
  if (['asc', 'desc'].includes(params.get('dir'))) state.sortDirection = params.get('dir');
  if (['api', 'cursor', 'all'].includes(params.get('platform'))) state.platform = params.get('platform');
  if (['global', 'us', 'all'].includes(params.get('region'))) state.region = params.get('region');
  if (['base', 'fast', 'long', 'all'].includes(params.get('tier'))) state.tier = params.get('tier');
  state.vendor = params.get('vendor') || 'all';
  state.query = params.get('q') || '';
  state.includeLegacy = params.get('legacy') === '1';
}

async function copyText(text, successMessage) {
  try { await navigator.clipboard.writeText(text); showToast(successMessage); }
  catch { showToast('浏览器未允许访问剪贴板，请手动复制。'); }
}

function toggleDetails(priceId, restoreFocus = false) {
  if (expandedRows.has(priceId)) expandedRows.delete(priceId);
  else expandedRows.add(priceId);
  render();
  if (restoreFocus) {
    const button = [...document.querySelectorAll('[data-expand-id]')].find((item) => item.dataset.expandId === priceId);
    if (button) button.focus();
  }
}

function cacheElements() {
  Object.assign(elements, {
    revision: byId('revision'), search: byId('search-input'), platform: byId('platform-select'), region: byId('region-select'),
    tier: byId('tier-select'), vendor: byId('vendor-select'), legacy: byId('legacy-toggle'),
    resultCount: byId('result-count'), boardTitle: byId('board-title'), summary: byId('comparison-summary'),
    loading: byId('loading-state'), error: byId('error-state'), errorMessage: byId('error-message'), empty: byId('empty-state'),
    comparison: byId('comparison-scroll'), body: byId('comparison-body'), unpricedNote: byId('unpriced-note'),
    listFooter: byId('list-footer'), listPosition: byId('list-position'), loadMore: byId('load-more'), toast: byId('toast'),
  });
}

function bindEvents() {
  elements.search.addEventListener('input', () => updateState({ query: elements.search.value }));
  elements.platform.addEventListener('change', () => updateState({ platform: elements.platform.value }));
  elements.region.addEventListener('change', () => updateState({ region: elements.region.value }));
  elements.tier.addEventListener('change', () => updateState({ tier: elements.tier.value }));
  elements.vendor.addEventListener('change', () => updateState({ vendor: elements.vendor.value }));
  elements.legacy.addEventListener('change', () => updateState({ includeLegacy: elements.legacy.checked }));
  byId('reset-filters').addEventListener('click', resetFilters);
  byId('empty-reset').addEventListener('click', resetFilters);
  byId('retry-load').addEventListener('click', loadPriceCard);
  byId('share-view').addEventListener('click', () => copyText(currentViewUrl(), '当前视图链接已复制'));

  document.querySelectorAll('[data-sort-key]').forEach((button) => {
    button.addEventListener('click', () => {
      const key = button.dataset.sortKey;
      if (state.sortKey === key) state.sortDirection = state.sortDirection === 'asc' ? 'desc' : 'asc';
      else { state.sortKey = key; state.sortDirection = 'asc'; }
      state.visible = 30;
      syncSortHeaders();
      render();
    });
  });

  elements.loadMore.addEventListener('click', () => { state.visible += 30; render(); });
  elements.body.addEventListener('click', (event) => {
    const expandButton = event.target.closest('[data-expand-id]');
    if (expandButton) { toggleDetails(expandButton.dataset.expandId, true); return; }
    const copyButton = event.target.closest('[data-copy-model]');
    if (copyButton) { copyText(copyButton.dataset.copyModel, '模型 ID 已复制'); return; }
    if (event.target.closest('a, button, input, select')) return;
    const row = event.target.closest('tr.model-row');
    if (row) toggleDetails(row.dataset.priceId);
  });

  byId('filter-toggle').addEventListener('click', (event) => {
    const button = event.currentTarget;
    const isOpen = byId('secondary-filters').classList.toggle('is-open');
    button.setAttribute('aria-expanded', String(isOpen));
    button.textContent = isOpen ? '收起筛选' : '展开筛选';
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const lastId = [...expandedRows].pop();
      if (lastId) toggleDetails(lastId, true);
    }
    if (event.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
      event.preventDefault();
      elements.search.focus();
    }
  });
}

function start(savedState) {
  cacheElements();
  readViewFromUrl();
  if (savedState?.view) {
    const allowed = ['sortKey', 'sortDirection', 'platform', 'region', 'tier', 'vendor', 'query', 'includeLegacy', 'visible'];
    allowed.forEach((key) => { if (savedState.view[key] !== undefined) state[key] = savedState.view[key]; });
    if (!PARTS.includes(state.sortKey)) state.sortKey = 'input';
    if (Array.isArray(savedState.view.expanded)) savedState.view.expanded.forEach((id) => expandedRows.add(id));
  }
  syncControls();
  bindEvents();
  return loadPriceCard();
}

if (typeof module !== 'undefined' && module.exports) module.exports = { parseCsv, partPrice };

if (typeof document !== 'undefined') {
  const hot = window.openArtifacts?.hot;
  if (hot) {
    hot.snapshot(() => ({ view: { ...state, expanded: [...expandedRows] } }));
    hot.ready(start);
  } else start();
}
