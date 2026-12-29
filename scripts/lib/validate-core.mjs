/**
 * price-card.csv 发布校验核心逻辑（纯函数、零依赖、不导入任何消费方代码）。
 * 供 scripts/validate.mjs、scripts/probe.mjs 与测试共同调用。
 */

import { HEADER, parseCsvStrict, parseCsvIndependent } from './csv.mjs';

export const BASELINE_REQUIRED_VENDORS = Object.freeze([
  'openai', 'anthropic', 'google', 'deepseek', 'moonshot', 'minimax', 'xai', 'zai', 'meta', 'amazon',
]);

const PRICE_PARTS = ['input', 'output', 'cache_read', 'cache_write'];
const MODE_SET = new Set(['fixed', 'same_as_input', 'unpriced']);
const LIFECYCLE_SET = new Set(['current', 'legacy']);
const SOURCE_KIND_SET = new Set(['official', 'official-secondary', 'historical-first-party']);
const PAGE_ROLE_SET = new Set(['vendor-pricing', 'model-html-table', 'model-text', 'summary', 'reference-first-party']);

const DECIMAL_RE = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const INT_POS_RE = /^[1-9][0-9]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE_ID_RE = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const FETCH_MODE_SET = new Set(['markdown', 'markdown-preferred', 'google-markdown-html', 'html-mdx', 'html', 'text']);
const SOURCE_PARSER_SET = new Set([
  'openai', 'anthropic', 'google', 'deepseek', 'kimi', 'minimax', 'xai', 'zai', 'meta', 'amazon',
  'openai-deprecations', 'anthropic-deprecations', 'google-deprecations',
  'grok-build-summary', 'grok-build-model', 'llms-txt-links',
]);

function isValidHttpsUrl(value) {
  if (typeof value !== 'string' || !value || /\s/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function isValidIsoDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 两个 YYYY-MM-DD 之间的天数差（按 UTC 零点计算，避免夏令时误差）。 */
export function daysBetween(fromIso, toIso) {
  const [fy, fm, fd] = fromIso.split('-').map(Number);
  const [ty, tm, td] = toIso.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

export function utcTodayIso(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

/**
 * 执行全部发布检查，返回 { ok, errors, stats }。
 * errors 为数组，每项 { scope, priceId?, column?, message }；所有层独立收集，不遇错即停。
 */
export function validateCard({ csvText, coverage, asOf = utcTodayIso(), checkCoverage = true, staleAfterDays = 30 }) {
  const errors = [];
  const push = (message, { scope = 'file', priceId = null, column = null } = {}) => {
    errors.push({ scope, ...(priceId ? { priceId } : {}), ...(column ? { column } : {}), message });
  };

  if (!isValidIsoDate(asOf)) {
    push(`asOf 不是合法 YYYY-MM-DD 日期: ${asOf}`, { scope: 'config' });
    return { ok: false, errors, stats: {} };
  }

  // ── 第 1 层：字节与 CSV 语法、固定表头、双解析器独立回读 ──
  if (typeof csvText !== 'string') {
    push('CSV 内容不是字符串');
    return { ok: false, errors, stats: {} };
  }
  if (csvText.charCodeAt(0) === 0xfeff) {
    push('文件带 UTF-8 BOM（禁止）');
  }
  // 原文级行尾检查：不能把 \r\n 里的 \n 误报
  const crlfCount = (csvText.match(/\r\n/g) || []).length;
  const crCount = (csvText.match(/\r/g) || []).length;
  const lfCount = (csvText.match(/\n/g) || []).length;
  if (crCount !== crlfCount || lfCount !== crlfCount) {
    push(`行尾不统一为 CRLF（CR 出现 ${crCount} 次，LF 出现 ${lfCount} 次，CRLF 共 ${crlfCount} 次）`);
  }
  if (!csvText.endsWith('\r\n')) {
    push('文件末尾缺少 CRLF 换行');
  }

  let strictResult = null;
  try {
    strictResult = parseCsvStrict(csvText);
  } catch (e) {
    push(`严格 CSV 解析失败：${e.message}`);
  }

  // 独立解析器 B 回读比对（在严格解析成功且无明显 BOM 问题下也独立跑）
  try {
    const independentRows = parseCsvIndependent(csvText);
    if (strictResult) {
      if (independentRows.length !== strictResult.records.length) {
        push(`独立解析回读行数不一致（主解析 ${strictResult.records.length} vs 独立解析 ${independentRows.length}）`);
      } else {
        for (let i = 0; i < independentRows.length; i++) {
          const r1 = strictResult.records[i];
          const r2 = independentRows[i];
          if (r1.length !== r2.length || r1.some((v, j) => v !== r2[j])) {
            push(`独立解析回读与主解析在第 ${i + 1} 个 CSV 记录处不一致`, { scope: 'roundtrip', priceId: r1[2] || null });
            break;
          }
        }
      }
      // 序列化回写一致：能解析的合法文件序列化后应与原文一致（对符合 RFC4180 最小引号的文件）
    }
  } catch (e) {
    push(`独立 CSV 解析器回读失败：${e.message}`, { scope: 'roundtrip' });
  }

  if (!strictResult) return { ok: false, errors, stats: {} };

  const { records, physicalLines } = strictResult;
  if (records.length === 0) {
    push('CSV 没有任何行');
    return { ok: false, errors, stats: {} };
  }

  // 表头逐字节检查
  const expectedHeaderLine = HEADER.join(',');
  const firstNewline = csvText.indexOf('\r\n');
  const rawHeaderLine = firstNewline >= 0 ? csvText.slice(0, firstNewline) : csvText;
  if (rawHeaderLine !== expectedHeaderLine) {
    push('表头未逐字节等于固定 28 列表头（不允许引号包裹表头、改名、增删或调序）', { scope: 'header' });
  }
  const header = records[0];
  if (header.length !== 28 || HEADER.some((h, i) => header[i] !== h)) {
    push(`表头字段不匹配固定 28 列（实际 ${header.length} 列）`, { scope: 'header' });
    return { ok: false, errors, stats: {} };
  }

  const dataRows = records.slice(1);
  if (dataRows.length === 0) {
    push('CSV 没有任何价格数据行', { scope: 'file' });
  }

  // ── 第 2 层：每行列数与字段规则 ──
  const objs = [];
  const seenPriceIds = new Map();
  const seenTuple = new Map();
  const aliasOwnerByCtx = new Map(); // `${product}|${region}|${aliasNorm}` -> priceId
  const modelGroups = new Map(); // `${product}|${region}|${modelLower}` -> { rowCount, bareOwners: [] }

  for (let i = 0; i < dataRows.length; i++) {
    const rec = dataRows[i];
    const physLine = physicalLines[i + 1];
    if (rec.length !== 28) {
      push(`第 ${physLine} 行字段数为 ${rec.length}，必须恰好为 28`, { scope: 'row', priceId: rec[2] || null });
      continue;
    }
    const obj = {};
    HEADER.forEach((k, j) => { obj[k] = rec[j]; });
    obj._line = physLine;
    objs.push(obj);

    const pid = obj.price_id;
    const ctx = { scope: 'row', priceId: pid || `第${physLine}行` };
    const fail = (col, msg) => push(`${msg}（列 ${col}）`, { ...ctx, column: col });

    // 单行空白/换行检查
    for (const k of HEADER) {
      if (/[\r\n]/.test(obj[k])) fail(k, '字段内含换行符');
    }

    if (obj.format_version !== '1') fail('format_version', `format_version 必须为 1，实际 "${obj.format_version}"`);
    if (!/^\d{4}-\d{2}-\d{2}\.[1-9][0-9]*$/.test(obj.card_revision) || !isValidIsoDate(obj.card_revision.slice(0, 10))) {
      fail('card_revision', `card_revision 格式应为 YYYY-MM-DD.n，实际 "${obj.card_revision}"`);
    }

    if (!pid) fail('price_id', 'price_id 不能为空');
    if (/[\s,|\r\n]/.test(pid) || !/^[\x21-\x7e]+$/.test(pid)) fail('price_id', 'price_id 只能是可见 ASCII 且不含空格、逗号、竖线');
    const pidParts = pid.split('/');
    if (pidParts.length < 5 || pidParts.some((s) => s === '')) {
      fail('price_id', 'price_id 至少由 5 个非空 `/` 分段组成（建议 产品/厂商/区域/型号/档位）');
    } else if (pidParts[0] !== obj.product || pidParts[1] !== obj.vendor || pidParts[2] !== obj.region) {
      fail('price_id', `price_id 前三段应与 product/vendor/region 一致（实际前缀 ${pidParts.slice(0, 3).join('/')}）`);
    }
    if (seenPriceIds.has(pid)) {
      fail('price_id', `price_id 重复（首次出现在物理行 ${seenPriceIds.get(pid)}）`);
    } else {
      seenPriceIds.set(pid, physLine);
    }

    const slugRe = /^[a-z0-9][a-z0-9-]*$/;
    if (!slugRe.test(obj.vendor)) fail('vendor', `vendor 必须是小写 slug，实际 "${obj.vendor}"`);
    if (!slugRe.test(obj.product)) fail('product', `product 必须是小写 slug，实际 "${obj.product}"`);
    if (!slugRe.test(obj.region)) fail('region', `region 必须是小写 slug，实际 "${obj.region}"`);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(obj.model)) fail('model', `model 必须是规范型号写法，实际 "${obj.model}"`);
    if (!slugRe.test(obj.tier)) fail('tier', `tier 必须是小写 slug，实际 "${obj.tier}"`);

    const tupleKey = `${obj.product}|${obj.region}|${obj.model.toLowerCase()}|${obj.tier}`;
    if (seenTuple.has(tupleKey)) fail('tier', `同一 (product, region, model, tier) 出现多行：${tupleKey}`);
    seenTuple.set(tupleKey, pid);

    if (!LIFECYCLE_SET.has(obj.lifecycle)) fail('lifecycle', `lifecycle 只能是 current 或 legacy，实际 "${obj.lifecycle}"`);
    if (obj.display_name !== obj.display_name.trim()) fail('display_name', 'display_name 不允许首尾空白');

    // aliases 单行格式
    let aliasList = [];
    if (obj.aliases !== '') {
      aliasList = obj.aliases.split('|');
      for (const a of aliasList) {
        if (!a || a !== a.trim()) fail('aliases', `aliases 存在空项或首尾空白项：${JSON.stringify(a)}`);
      }
      if (new Set(aliasList).size !== aliasList.length) fail('aliases', 'aliases 存在完全重复的项');
      const lowerSet = new Set(aliasList.map((a) => a.toLowerCase()));
      if (lowerSet.size !== aliasList.length) fail('aliases', 'aliases 存在转小写后重复的项（大小写变体不要重复登记）');
      const sorted = [...aliasList].sort();
      if (sorted.join('|') !== aliasList.join('|')) fail('aliases', 'aliases 未按代码点升序排列（可先运行 node scripts/format-csv.mjs）');
    }

    // 四类价格
    for (const part of PRICE_PARTS) {
      const mode = obj[`${part}_mode`];
      const val = obj[`${part}_usd_per_million`];
      if (!MODE_SET.has(mode)) {
        fail(`${part}_mode`, `收费状态只能是 fixed / same_as_input / unpriced，实际 "${mode}"`);
        continue;
      }
      if (part === 'input' && mode === 'same_as_input') {
        fail('input_mode', 'input_mode 不能为 same_as_input（输入价不能跟随自身）');
      }
      if (mode === 'fixed') {
        if (val === '') {
          fail(`${part}_usd_per_million`, 'mode 为 fixed 时数字列必填');
        } else if (!DECIMAL_RE.test(val) || !Number.isFinite(Number(val))) {
          fail(`${part}_usd_per_million`, `fixed 价格必须是非负普通十进制（禁止负数、科学计数法、货币符号、千分位），实际 "${val}"`);
        }
      } else if (val !== '') {
        fail(`${part}_usd_per_million`, `mode 为 ${mode} 时数字列必须留空，实际 "${val}"`);
      }
    }

    // 长上下文单行列约束
    const hasAbove = obj.long_context_above !== '';
    const hasTarget = obj.long_context_target_price_id !== '';
    if (hasAbove !== hasTarget) {
      fail('long_context_above', 'long_context_above 与 long_context_target_price_id 必须同时存在或同时留空');
    }
    if (hasAbove && (!INT_POS_RE.test(obj.long_context_above) || !Number.isSafeInteger(Number(obj.long_context_above)))) {
      fail('long_context_above', `long_context_above 必须是正整数 Token 门槛，实际 "${obj.long_context_above}"`);
    }

    // 证据与日期
    let urlOk = false;
    try {
      const u = new URL(obj.source_url);
      urlOk = u.protocol === 'https:' && Boolean(u.hostname) && !/\s/.test(obj.source_url);
    } catch { urlOk = false; }
    if (!urlOk) fail('source_url', `source_url 必须是合法的 https:// 公开证据 URL，实际 "${obj.source_url}"`);

    if (!SOURCE_KIND_SET.has(obj.source_kind)) fail('source_kind', `source_kind 非法：${obj.source_kind}`);
    if (!PAGE_ROLE_SET.has(obj.source_page_role)) fail('source_page_role', `source_page_role 非法：${obj.source_page_role}`);

    if (obj.source_kind === 'official' && obj.source_page_role === 'reference-first-party') {
      fail('source_page_role', 'source_kind=official 时 source_page_role 不能为 reference-first-party');
    }
    if (obj.source_kind === 'official-secondary') {
      if (obj.source_page_role === 'reference-first-party') fail('source_page_role', 'official-secondary 不能用 reference-first-party');
      if (!obj.note.trim()) fail('note', 'official-secondary 必须在 note 写明使用次级官方来源的原因');
    }
    if (obj.source_kind === 'historical-first-party') {
      if (obj.source_page_role !== 'reference-first-party') fail('source_page_role', 'historical-first-party 必须搭配 reference-first-party');
      if (obj.lifecycle !== 'legacy') fail('lifecycle', 'historical-first-party（历史参考证据）行的 lifecycle 必须为 legacy');
    }

    if (!isValidIsoDate(obj.checked_at)) {
      fail('checked_at', `checked_at 不是合法 YYYY-MM-DD 日期：${obj.checked_at}`);
    } else {
      const age = daysBetween(obj.checked_at, asOf);
      if (age < 0) fail('checked_at', `checked_at（${obj.checked_at}）晚于核查基准日（${asOf}）`);
      else if (age > staleAfterDays) fail('checked_at', `核对日期已过期：checked_at=${obj.checked_at}，距基准日 ${asOf} 已 ${age} 天（上限 ${staleAfterDays} 天）`);
    }

    for (const col of ['valid_from', 'valid_to']) {
      if (obj[col] !== '' && !isValidIsoDate(obj[col])) fail(col, `${col} 不是合法 YYYY-MM-DD：${obj[col]}`);
    }
    if (obj.valid_from && obj.valid_to && obj.valid_to < obj.valid_from) {
      fail('valid_to', `valid_to（${obj.valid_to}）早于 valid_from（${obj.valid_from}）`);
    }
    if ((obj.lifecycle === 'legacy' || obj.source_kind !== 'official' || obj.valid_to !== '') && !obj.note.trim()) {
      fail('note', 'lifecycle=legacy、source_kind 非 official 或填写了 valid_to 时 note 必填');
    }

    // 跨行收集结构
    const modelGroupKey = `${obj.product}|${obj.region}|${obj.model.toLowerCase()}`;
    if (!modelGroups.has(modelGroupKey)) modelGroups.set(modelGroupKey, { rows: [], bareOwners: [] });
    const mg = modelGroups.get(modelGroupKey);
    mg.rows.push(pid);
    let ownsBareModel = false;

    for (const a of aliasList) {
      const na = a.toLowerCase();
      if (na === obj.model.toLowerCase()) ownsBareModel = true;
      const ak = `${obj.product}|${obj.region}|${na}`;
      const owner = aliasOwnerByCtx.get(ak);
      if (owner && owner !== pid) {
        fail('aliases', `匹配键 "${a}" 在同一 product+region 内冲突（已被 ${owner} 使用）`);
      } else {
        aliasOwnerByCtx.set(ak, pid);
      }
    }
    if (ownsBareModel) mg.bareOwners.push(pid);
  }

  // ── 第 3 层：跨行全局一致性 ──
  if (objs.length > 0) {
    const firstRev = objs[0].card_revision;
    for (const o of objs) {
      if (o.card_revision !== firstRev) {
        push(`card_revision 全文件不一致：${o.price_id} 为 ${o.card_revision}，首行为 ${firstRev}`, { scope: 'cross-row', priceId: o.price_id, column: 'card_revision' });
        break;
      }
    }

    // 行顺序：严格按 UTF-8 字节升序
    for (let i = 1; i < objs.length; i++) {
      const cmp = Buffer.compare(Buffer.from(objs[i - 1].price_id, 'utf8'), Buffer.from(objs[i].price_id, 'utf8'));
      if (cmp > 0) {
        push(`行顺序未按 price_id 的 UTF-8 字节序升序：第 ${objs[i - 1]._line} 行 "${objs[i - 1].price_id}" 排在 "${objs[i].price_id}" 之前`, { scope: 'order', priceId: objs[i].price_id, column: 'price_id' });
      }
    }

    // 别名不跨组遮蔽规范 model，且每组恰好一个裸 model 归属行
    const modelValuesByCtx = new Map(); // `${product}|${region}` -> Set<modelLower>
    for (const o of objs) {
      const k = `${o.product}|${o.region}`;
      if (!modelValuesByCtx.has(k)) modelValuesByCtx.set(k, new Set());
      modelValuesByCtx.get(k).add(o.model.toLowerCase());
    }
    for (const o of objs) {
      const knownModels = modelValuesByCtx.get(`${o.product}|${o.region}`);
      for (const a of (o.aliases ? o.aliases.split('|') : [])) {
        const al = a.toLowerCase();
        if (al !== o.model.toLowerCase() && knownModels.has(al)) {
          push(`匹配键 "${a}" 与另一型号组规范 model "${al}" 冲突（会遮蔽裸型号归属）`, { scope: 'cross-row', priceId: o.price_id, column: 'aliases' });
        }
      }
    }
    for (const [groupKey, info] of modelGroups) {
      if (info.bareOwners.length !== 1) {
        push(`型号组 ${groupKey} 必须恰好一行在 aliases 中登记裸 model，实际有 ${info.bareOwners.length} 行（${info.bareOwners.join(', ')}）`, { scope: 'cross-row', column: 'aliases' });
      }
    }

    // 长上下文目标与无环检查
    const byPriceId = new Map(objs.map((o) => [o.price_id, o]));
    for (const o of objs) {
      if (o.long_context_target_price_id === '') continue;
      const t = byPriceId.get(o.long_context_target_price_id);
      if (!t) {
        push(`长上下文目标不存在：${o.long_context_target_price_id}`, { scope: 'reference', priceId: o.price_id, column: 'long_context_target_price_id' });
        continue;
      }
      if (t.product !== o.product || t.region !== o.region) {
        push(`长上下文目标跨 product/region：基础行 ${o.product}/${o.region} 指向 ${t.product}/${t.region}`, { scope: 'reference', priceId: o.price_id, column: 'long_context_target_price_id' });
      }
      if (t.model !== o.model) {
        push(`长上下文目标行的 model（${t.model}）与基础行 model（${o.model}）不一致`, { scope: 'reference', priceId: o.price_id, column: 'long_context_target_price_id' });
      }
      if (t.long_context_above !== '' || t.long_context_target_price_id !== '') {
        push(`长上下文目标行不得再带长上下文规则：目标 ${t.price_id} 仍指向 ${t.long_context_target_price_id}`, { scope: 'reference', priceId: o.price_id, column: 'long_context_target_price_id' });
      }
      // 环检测（防御性）
      let cur = t;
      const visited = new Set([o.price_id]);
      while (cur && cur.long_context_target_price_id) {
        if (visited.has(cur.price_id)) {
          push(`长上下文引用成环，涉及 ${cur.price_id}`, { scope: 'reference', priceId: o.price_id });
          break;
        }
        visited.add(cur.price_id);
        cur = byPriceId.get(cur.long_context_target_price_id);
      }
    }
  }

  // ── 第 4 层：厂商覆盖配置与覆盖新鲜度 ──
  if (checkCoverage) {
    if (!coverage || typeof coverage !== 'object') {
      push('缺少覆盖配置 coverage（config/coverage.json）', { scope: 'coverage' });
    } else {
      const vendors = Array.isArray(coverage.vendors) ? coverage.vendors : [];
      const sourceIds = new Set();
      const registerSourceId = (source, label) => {
        if (!source || typeof source !== 'object') {
          push(`${label} 不是对象`, { scope: 'coverage' });
          return false;
        }
        if (typeof source.sourceId !== 'string' || !SOURCE_ID_RE.test(source.sourceId)) {
          push(`${label} 缺少合法 sourceId`, { scope: 'coverage' });
        } else if (sourceIds.has(source.sourceId)) {
          push(`维护期 sourceId 重复：${source.sourceId}`, { scope: 'coverage' });
        } else {
          sourceIds.add(source.sourceId);
          return true;
        }
        return false;
      };
      const registerSource = (source, label, { urlPrefix = false } = {}) => {
        if (!source || typeof source !== 'object') {
          push(`${label} 不是对象`, { scope: 'coverage' });
          return;
        }
        registerSourceId(source, label);
        const urlValue = urlPrefix ? source.urlPrefix : source.url;
        if (!isValidHttpsUrl(urlValue)) {
          push(`${label} 缺少合法的 ${urlPrefix ? 'urlPrefix' : 'url'}`, { scope: 'coverage' });
        }
        if (typeof source.fetchMode !== 'string' || !FETCH_MODE_SET.has(source.fetchMode)) {
          push(`${label} 含有未登记的 fetchMode：${source.fetchMode}`, { scope: 'coverage' });
        }
        if (typeof source.parser !== 'string' || !SOURCE_PARSER_SET.has(source.parser)) {
          push(`${label} 含有未登记的 parser：${source.parser}`, { scope: 'coverage' });
        }
      };
      if (coverage.schema !== 2) {
        push('覆盖配置 schema 必须为 2（包含 sourceId 与 productSources 来源登记）', { scope: 'coverage' });
      }
      if (staleAfterDays !== 30 || Number(coverage.staleAfterDays) !== 30) {
        push('覆盖配置的 staleAfterDays 固定为 30（与价格核对有效期一致）', { scope: 'coverage' });
      }
      const byVendor = new Map();
      for (const v of vendors) {
        if (!v || typeof v.vendor !== 'string' || !v.vendor) {
          push('coverage.vendors 存在缺 vendor 字段的项', { scope: 'coverage' });
          continue;
        }
        if (byVendor.has(v.vendor)) push(`coverage.vendors 重复厂商 ${v.vendor}`, { scope: 'coverage' });
        byVendor.set(v.vendor, v);
        registerSource({ ...v, url: Array.isArray(v.officialPages) ? v.officialPages[0] : null }, `coverage 厂商 ${v.vendor} 主来源`);
        if (!Array.isArray(v.officialPages) || v.officialPages.length === 0 || v.officialPages.some((u) => !isValidHttpsUrl(u))) {
          push(`coverage 厂商 ${v.vendor} 缺少合法的 officialPages`, { scope: 'coverage' });
        }
        if (v.lifecyclePages !== undefined) {
          push(`coverage 厂商 ${v.vendor} 使用了未识别字段 lifecyclePages；生命周期来源统一使用 lifecycleSources`, { scope: 'coverage' });
        }
        if (v.lifecycleSources !== undefined) {
          if (!Array.isArray(v.lifecycleSources)) {
            push(`coverage 厂商 ${v.vendor} 的 lifecycleSources 必须是数组`, { scope: 'coverage' });
          } else {
            v.lifecycleSources.forEach((source, index) => registerSource(source, `coverage 厂商 ${v.vendor} lifecycleSources[${index}]`));
          }
        }
        try { new RegExp(v.idPattern || 'a^'); } catch (e) { push(`coverage 厂商 ${v.vendor} 的 idPattern 不是合法正则：${e.message}`, { scope: 'coverage' }); }
      }

      const productSources = coverage.productSources && typeof coverage.productSources === 'object' ? coverage.productSources : {};
      const csvProducts = new Set(objs.map((o) => o.product));
      const vendorBackedProducts = new Set(vendors.flatMap((v) => Array.isArray(v.priceProducts) ? v.priceProducts : []));
      const cursorSource = productSources.cursor;
      if (!cursorSource || typeof cursorSource !== 'object') {
        push('coverage.productSources.cursor 缺少 Cursor 产品来源登记', { scope: 'coverage' });
      }
      for (const [product, source] of Object.entries(productSources)) {
        registerSourceId(source, `coverage.productSources.${product}`);
        if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
        if (!Array.isArray(source.priceProducts) || !source.priceProducts.includes(product)) {
          push(`coverage.productSources.${product}.priceProducts 必须包含 ${product}`, { scope: 'coverage' });
        }
        if (csvProducts.has(product) && !vendorBackedProducts.has(product) && !source.summary && !source.modelPage) {
          push(`coverage.productSources.${product} 已有 CSV 行但缺少可执行价格来源（至少需要 summary 或 modelPage）`, { scope: 'coverage' });
        }
        for (const role of ['summary', 'modelIndex']) {
          if (source[role] !== undefined) registerSource(source[role], `coverage.productSources.${product}.${role}`);
        }
        if (source.modelPage !== undefined) {
          registerSource(source.modelPage, `coverage.productSources.${product}.modelPage`, { urlPrefix: true });
        }
      }
      for (const product of csvProducts) {
        if (!vendorBackedProducts.has(product) && !productSources[product]) {
          push(`CSV 产品 ${product} 没有厂商 priceProducts 或 productSources 来源登记`, { scope: 'coverage', column: 'product' });
        }
      }
      if (cursorSource && typeof cursorSource === 'object') {
        for (const role of ['summary', 'modelIndex', 'modelPage']) {
          if (!cursorSource[role]) push(`coverage.productSources.cursor 缺少 ${role} 来源`, { scope: 'coverage' });
        }
        const discoveryId = cursorSource.modelPage?.discoverySourceId;
        const expectedDiscoveryId = cursorSource.modelIndex?.sourceId;
        if (!discoveryId || discoveryId !== expectedDiscoveryId || !sourceIds.has(discoveryId)) {
          push(`coverage.productSources.cursor.modelPage 的 discoverySourceId 必须指向 cursor.modelIndex.sourceId（实际为 ${discoveryId}）`, { scope: 'coverage' });
        }
      }

      for (const req of BASELINE_REQUIRED_VENDORS) {
        const v = byVendor.get(req);
        if (!v) push(`基线要求覆盖的厂商 ${req} 不在 config/coverage.json 的 vendors 中`, { scope: 'coverage' });
        else if (v.required !== true) push(`基线厂商 ${req} 的 required 必须为 true（不能关闭基线覆盖）`, { scope: 'coverage' });
      }

      const vendorChecks = coverage.vendorChecks && typeof coverage.vendorChecks === 'object' ? coverage.vendorChecks : {};
      const csvVendors = new Set(objs.map((o) => o.vendor));
      for (const v of vendors) {
        // required:false 只允许预登记且尚无数据行的厂商；一旦 CSV 使用就必须有真实核查记录。
        if (v.required !== true && !csvVendors.has(v.vendor)) continue;
        const chk = vendorChecks[v.vendor];
        if (!chk || typeof chk !== 'object') {
          push(`厂商 ${v.vendor} 缺少 vendorChecks 官方页核查记录`, { scope: 'coverage' });
          continue;
        }
        if (!isValidIsoDate(chk.checkedAt || '')) {
          push(`厂商 ${v.vendor} 的 vendorChecks.checkedAt 不是合法日期：${chk.checkedAt}`, { scope: 'coverage' });
        } else {
          const age = daysBetween(chk.checkedAt, asOf);
          if (age < 0 || age > staleAfterDays) {
            push(`厂商 ${v.vendor} 的官方页覆盖核查已过期或日期异常（checkedAt=${chk.checkedAt}，基准日 ${asOf}，相差 ${age} 天，上限 ${staleAfterDays}）`, { scope: 'coverage' });
          }
        }
        if (!Array.isArray(chk.pages) || chk.pages.length === 0) push(`厂商 ${v.vendor} 的 vendorChecks.pages 为空`, { scope: 'coverage' });
        if (!Array.isArray(chk.modelsSeen) || chk.modelsSeen.length === 0 || chk.modelsSeen.some((m) => typeof m !== 'string' || !m.trim())) {
          push(`厂商 ${v.vendor} 的 vendorChecks.modelsSeen 为空或含非法值（不能以 0 个型号冒充完成核查）`, { scope: 'coverage' });
        }
      }

      // CSV 中每个 vendor 必须归属到已登记覆盖的厂商
      for (const cv of csvVendors) {
        if (!byVendor.has(cv)) push(`CSV 中出现未在 config/coverage.json 登记核查归属的厂商：${cv}`, { scope: 'coverage', column: 'vendor' });
      }
    }
  }

  const stats = {
    rows: objs.length,
    distinctModels: modelGroups.size,
    longContextBaseRows: objs.filter((o) => o.long_context_above !== '').length,
    lifecycle: countBy(objs, (o) => o.lifecycle),
    sourceKind: countBy(objs, (o) => o.source_kind),
    sourcePageRole: countBy(objs, (o) => o.source_page_role),
    products: countBy(objs, (o) => o.product),
    vendors: [...new Set(objs.map((o) => o.vendor))].sort(),
  };

  return { ok: errors.length === 0, errors, stats };
}

function countBy(arr, fn) {
  const out = {};
  for (const x of arr) {
    const k = fn(x);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}
