#!/usr/bin/env node
/**
 * 只读核查探针（绝不自动改写 price-card.csv 或 config/*）。
 *
 * 用法：
 *   node scripts/probe.mjs                         # 三方对照报告（官方 CSV 记录 vs LiteLLM / models.dev 参考源 + 覆盖/新鲜度）
 *   node scripts/probe.mjs --check                 # 存在发布级过期/覆盖缺口/历史证据断链时退出码为 1
 *   node scripts/probe.mjs --vendor-scan <目录>     # 实时抓十家官方定价页，输出型号候选与 CSV 差集到指定缓存目录（不写仓内文件）
 *   node scripts/probe.mjs --product-scan <目录>    # 抓 Cursor 总表、llms.txt 索引与专页价格表到指定缓存目录（不写仓内文件）
 *   node scripts/probe.mjs --official-snippets <目录> # 抓取 CSV 中引用的官方页面，截取型号附近片段供 Agent 核对
 *   node scripts/probe.mjs --discover <模型ID>      # 查参考源候选行并标出真第一方 / 转售 / 疑似套餐零价
 *
 * 可选参数：
 *   --cache <目录>            参考源 JSON 缓存目录（默认每次联网重新下载；只有加 --use-cache 才复用未过期缓存并打印缓存年龄）
 *   --use-cache               显式允许复用 --cache 中已存在的参考源 JSON（默认复用上限 6 小时，超时自动重抓）
 *   --use-cache-hours <小时>  自定义缓存最大可复用小时数（默认 6）
 *   --litellm-file <路径>     从本地文件读取 LiteLLM JSON（测试/离线复核用，不联网）
 *   --models-dev-file <路径>  从本地文件读取 models.dev JSON（测试/离线复核用，不联网）
 *   --as-of YYYY-MM-DD        覆盖新鲜度基准日（默认当前 UTC 日期；复核历史 tag 时使用）
 *   --all                     在 Markdown 报告中展开一致项（默认只展开差异与待办项）
 *   --json                    以 JSON 输出报告（stdout）
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseCsvStrict, HEADER } from './lib/csv.mjs';
import { validateCard, utcTodayIso, isValidIsoDate, daysBetween } from './lib/validate-core.mjs';
import {
  cleanHtmlText, parseOpenAIPricing, parseAnthropicPricing, parseGooglePricing,
  parseDeepSeekPricing, parseKimiPricing, parseMiniMaxPricing, parseXaiPricing,
  parseZaiPricing, parseMetaPricing, parseAmazonErgoModelCard,
  parseGrokBuildSummary, parseGrokBuildModelIndex, parseGrokBuildModelPage,
} from './lib/official-parsers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) llm-rate-card-probe/1.0';

export function loadRepoFiles(repo = REPO) {
  const csvText = fs.readFileSync(path.join(repo, 'price-card.csv'), 'utf8');
  const coverage = JSON.parse(fs.readFileSync(path.join(repo, 'config', 'coverage.json'), 'utf8'));
  const sources = JSON.parse(fs.readFileSync(path.join(repo, 'config', 'probe-sources.json'), 'utf8'));
  const { records } = parseCsvStrict(csvText);
  const rows = records.slice(1).map((r) => Object.fromEntries(HEADER.map((k, i) => [k, r[i]])));
  return { csvText, coverage, sources, rows };
}

async function fetchWithTimeout(url, { accept = 'text/markdown,text/html;q=0.9,*/*;q=0.8', timeoutMs = 25000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, { headers: { 'user-agent': USER_AGENT, accept }, redirect: 'follow', signal: ctrl.signal });
    const text = await res.text();
    return {
      ok: res.ok, status: res.status, url, finalUrl: res.url, redirectCountNote: res.url !== url ? `最终 URL ${res.url}` : '',
      contentType: res.headers.get('content-type') || '', text, bytes: Buffer.byteLength(text, 'utf8'), elapsedMs: Date.now() - started,
      error: res.ok ? null : `HTTP ${res.status}`,
    };
  } catch (e) {
    return { ok: false, status: null, url, finalUrl: null, text: '', bytes: 0, elapsedMs: Date.now() - started, error: e.name === 'AbortError' ? `超时（>${timeoutMs}ms）` : e.message };
  } finally {
    clearTimeout(timer);
  }
}

function mdVariantUrl(url) {
  const u = new URL(url);
  let p = u.pathname.replace(/\/+$/, '');
  if (!p.endsWith('.md')) p += '.md';
  return `${u.origin}${p}${u.search}`;
}

export function slugForUrl(url) {
  const u = new URL(url);
  const base = (u.hostname + u.pathname).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 100);
  const hash = crypto.createHash('sha256').update(url).digest('hex').slice(0, 8);
  return `${base}-${hash}`;
}

function sameModelIdForHint(a, b) {
  return String(a).toLowerCase().replace(/\./g, '-') === String(b).toLowerCase().replace(/\./g, '-');
}

function parseParserModels(parserName, text, vendorConf) {
  const ignore = vendorConf.ignore ? new RegExp(vendorConf.ignore, 'i') : null;
  const keep = (id) => Boolean(id) && !(ignore && ignore.test(id));
  try {
    switch (parserName) {
      case 'openai': {
        const o = parseOpenAIPricing(text);
        return [...new Set([...o.standard.map((r) => r.model), ...o.grouped.map((r) => r.model)])].filter(keep);
      }
      case 'anthropic': {
        const a = parseAnthropicPricing(text);
        return [...new Set([...a.base.map((r) => r.model), ...a.fast.map((r) => r.model)])].filter(keep);
      }
      case 'google': {
        const g = parseGooglePricing(text);
        return [...g.keys()].filter(keep);
      }
      case 'deepseek': {
        const d = parseDeepSeekPricing(text);
        const ids = [...(d.models || []).map((m) => m.model), ...(d.legacyAliases || [])];
        return [...new Set(ids)].filter(keep);
      }
      case 'kimi': {
        // Kimi 的 DocTable 在 HTML <script> 内，外部传入的 text 若是纯文本会丢，因此调用方传 raw 或 html
        return [...parseKimiPricing(text).keys()].filter(keep);
      }
      case 'minimax': {
        return parseMiniMaxPricing(text).filter((m) => !m.isPartnerHosting && !m.isThirdPartyHosted).map((m) => m.model).filter(keep);
      }
      case 'xai': {
        return [...parseXaiPricing(text).keys()].filter(keep);
      }
      case 'zai': {
        return [...parseZaiPricing(text).keys()].filter(keep);
      }
      case 'meta': {
        return [...parseMetaPricing(text).keys()].filter(keep);
      }
      case 'amazon': {
        const a = parseAmazonErgoModelCard(text);
        const ids = a.ids && (a.ids.base || a.ids.global) ? [a.ids.base, a.ids.global, a.ids.geo].filter(Boolean) : a.tiers.map(() => 'amazon.ergo-1.0');
        return [...new Set(ids)].filter(keep);
      }
      default:
        throw new Error(`未登记的厂商 parser：${parserName}`);
    }
  } catch (e) {
    return { error: e.message };
  }
}

function extractRegexCandidates(text, vendorConf) {
  if (!vendorConf.idPattern) return [];
  const re = new RegExp(vendorConf.idPattern, 'gi');
  const ignore = vendorConf.ignore ? new RegExp(vendorConf.ignore, 'i') : null;
  const found = new Set();
  for (const m of text.matchAll(re)) {
    const id = m[0];
    if (ignore && ignore.test(id)) continue;
    found.add(id);
  }
  return [...found].sort();
}

/** --vendor-scan：实时抓每家官方页，写候选到 <dir>，绝不改 config/coverage.json。 */
export async function runVendorScan(dir, { coverage, rows }) {
  const vendorsDir = path.join(dir, 'vendors');
  const pagesDir = path.join(dir, 'pages');
  fs.mkdirSync(vendorsDir, { recursive: true });
  fs.mkdirSync(pagesDir, { recursive: true });

  const results = [];
  for (const v of coverage.vendors) {
    const fetched = [];
    const parserModelSet = new Set();
    const regexModelSet = new Set();
    for (const pageUrl of v.officialPages) {
      let r;
      const markdownPreferred = v.fetchMode === 'markdown' || v.fetchMode === 'markdown-preferred';
      if (markdownPreferred) {
        const mdUrl = mdVariantUrl(pageUrl);
        r = await fetchWithTimeout(mdUrl, { accept: 'text/markdown,text/plain,*/*' });
        if (!r.ok) {
          const fallback = await fetchWithTimeout(pageUrl, { accept: 'text/html,text/markdown,*/*' });
          fetched.push({ attempt: true, url: mdUrl, status: r.status, ok: r.ok, error: r.error, role: 'md-http-failed' });
          r = fallback;
        } else {
          r.usedUrl = mdUrl;
        }
      } else if (v.fetchMode === 'html-mdx') {
        r = await fetchWithTimeout(pageUrl, { accept: 'text/html,text/markdown,*/*' });
      } else {
        r = await fetchWithTimeout(pageUrl, { accept: 'text/markdown,text/html,*/*' });
      }

      const parseCurrent = (response) => response.ok ? parseParserModels(v.parser, response.text || '', v) : [];
      let parsedModels = parseCurrent(r);
      // HTTP 200 的空表/解析异常也属于失败：优先从成功的 .md 回退到原 HTML 页。
      if (markdownPreferred && r.usedUrl && (!Array.isArray(parsedModels) || parsedModels.length === 0 || parsedModels.error)) {
        fetched.push({
          attempt: true, url: r.url, requestedUrl: r.usedUrl, finalUrl: r.finalUrl, status: r.status, ok: r.ok,
          error: 'Markdown 未得到可执行型号列表', role: 'md-empty-or-parser-error',
          parserError: parsedModels && parsedModels.error ? parsedModels.error : '解析得到 0 个型号',
        });
        r = await fetchWithTimeout(pageUrl, { accept: 'text/html,text/markdown,*/*' });
        parsedModels = parseCurrent(r);
      }

      const bodyForParser = r.text || '';
      const cleanText = cleanHtmlText(bodyForParser);
      if (Array.isArray(parsedModels)) for (const m of parsedModels) parserModelSet.add(m);
      // 正则候选：对去脚本纯文本扫一次；Kimi 额外对原始 HTML 扫一次（型号在脚本里）
      const rxBase = extractRegexCandidates(cleanText, v);
      const rxRaw = v.parser === 'kimi' || !cleanText ? extractRegexCandidates(bodyForParser, v) : [];
      for (const m of [...rxBase, ...rxRaw]) if (!new RegExp(v.ignore || 'a^', 'i').test(m)) regexModelSet.add(m);

      const fileBase = path.join(pagesDir, slugForUrl(pageUrl));
      fs.writeFileSync(`${fileBase}.txt`, v.parser === 'kimi' ? cleanText : (bodyForParser.trimStart().startsWith('<') ? cleanText : bodyForParser), 'utf8');
      const parserError = parsedModels && parsedModels.error
        ? parsedModels.error
        : (r.ok && Array.isArray(parsedModels) && parsedModels.length === 0 ? '解析得到 0 个型号；按抓取/解析失败处理，不生成删除差集' : null);
      fetched.push({
        url: pageUrl, requestedUrl: r.usedUrl || r.url, finalUrl: r.finalUrl, status: r.status, ok: r.ok,
        contentType: r.contentType, bytes: r.bytes, elapsedMs: r.elapsedMs, error: r.error,
        parserModelCount: Array.isArray(parsedModels) ? parsedModels.length : 0,
        parserError,
        textFile: `${fileBase}.txt`,
      });
    }

    const parserModels = [...parserModelSet].sort();
    const regexCandidates = [...regexModelSet].sort();
    const priceRows = rows.filter((row) => (v.priceProducts || []).includes(row.product));
    const csvModels = [...new Set(priceRows.map((row) => row.model))].sort();
    const csvAliases = new Set();
    for (const row of priceRows) for (const a of (row.aliases ? row.aliases.split('|') : [])) csvAliases.add(a.toLowerCase());
    const inCsvModels = (m) => csvModels.some((c) => sameModelIdForHint(c, m));
    const inCsvAliases = (m) => csvAliases.has(m.toLowerCase()) || [...csvAliases].some((a) => sameModelIdForHint(a, m));
    const newCandidates = parserModels.filter((m) => !inCsvModels(m) && !inCsvAliases(m));
    const coveredByAliases = parserModels.filter((m) => !inCsvModels(m) && inCsvAliases(m));
    const finalPages = fetched.filter((page) => !page.attempt);
    const scanComplete = finalPages.length > 0 && finalPages.every((page) => page.ok && !page.parserError && page.parserModelCount > 0);
    const missingFromOfficial = scanComplete ? csvModels.filter((c) => !parserModels.some((m) => sameModelIdForHint(c, m))) : [];
    const todayIso = utcTodayIso();

    const vendorOut = {
      vendor: v.vendor, label: v.label, checkedAt: todayIso,
      fetchNote: v.fetchMode === 'html-mdx' ? 'Kimi 价表在 HTML 内联编译 MDX DocTable 中（.md 端点 tbody 为空）' : `fetchMode=${v.fetchMode}（markdown 模式优先 .md；HTTP 失败或解析为空回退原页）`,
      scanComplete, missingFromOfficialSuppressed: !scanComplete,
      pages: fetched, parserModels, regexCandidates, csvModels, newCandidates, coveredByAliases, missingFromOfficial,
      compareHint: 'parserModels 为从官方价格表结构化解析出的型号（主信号）；regexCandidates 仅为模式匹配补充线索。型号等价比较仅用于维护提示，不改变 CSV 匹配键规则',
    };
    fs.writeFileSync(path.join(vendorsDir, `${v.vendor}.json`), JSON.stringify(vendorOut, null, 2), 'utf8');
    results.push(vendorOut);
  }

  const lines = [
    '# 厂商官方页扫描（只读输出）', '',
    `- 生成日期（UTC）：${utcTodayIso()}`,
    `- 缓存目录：${path.resolve(dir)}`,
    '- 本工具**不会**自动修改 `config/coverage.json` 或 `price-card.csv`；核对页面后由维护者/Agent 手动更新 `vendorChecks` 与 CSV。', '',
    '| 厂商 | 页面状态 | 解析型号数 | 正则候选数 | CSV 型号数 | 页面新增候选数 | CSV 有而解析未见 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of results) {
    const st = r.pages.map((p) => {
      if (p.attempt) return `回退前:${p.role}`;
      if (!p.ok) return `失败:${p.error}`;
      if (p.parserError) return `解析失败:${p.parserError}`;
      return `${p.status}${p.requestedUrl.endsWith('.md') ? '(.md)' : ''}`;
    }).join(' / ');
    lines.push(`| ${r.label} | ${st} | ${r.parserModels.length} | ${r.regexCandidates.length} | ${r.csvModels.length} | ${r.newCandidates.length} | ${r.missingFromOfficial.length} |`);
  }
  fs.writeFileSync(path.join(dir, 'vendor-scan-report.md'), lines.join('\n') + '\n', 'utf8');
  console.log(lines.join('\n'));
  for (const r of results) {
    console.log(`\n[${r.vendor}] 页面新增候选（未在 CSV model 或 aliases 中）: ${r.newCandidates.join(', ') || '无'}`);
    if (r.coveredByAliases.length) console.log(`[${r.vendor}] 已由 CSV aliases 覆盖的型号: ${r.coveredByAliases.join(', ')}`);
    if (r.missingFromOfficialSuppressed) console.log(`[${r.vendor}] 来源抓取/解析不完整：已抑制 missingFromOfficial 删除差集，先修复来源`);
    else console.log(`[${r.vendor}] CSV 有而页面解析未见（按降级链核查，不要直接删）: ${r.missingFromOfficial.join(', ') || '无'}`);
  }
  return results;
}

/** --product-scan：读取 Cursor 总表、llms.txt 索引与索引发现的全部专页，绝不改 CSV/config。 */
export async function runProductScan(dir, { coverage }) {
  const source = coverage.productSources?.cursor;
  if (!source?.summary || !source?.modelIndex || !source?.modelPage) {
    throw new Error('config/coverage.json 缺少完整的 productSources.cursor 来源登记');
  }
  fs.mkdirSync(dir, { recursive: true });

  const summaryUrl = source.summary.fetchMode === 'markdown' ? mdVariantUrl(source.summary.url) : source.summary.url;
  let summaryResponse = await fetchWithTimeout(summaryUrl, { accept: 'text/markdown,text/html,*/*' });
  let summaryItems = summaryResponse.ok ? parseGrokBuildSummary(summaryResponse.text) : [];
  if ((!summaryResponse.ok || summaryItems.length === 0) && summaryUrl !== source.summary.url) {
    summaryResponse = await fetchWithTimeout(source.summary.url, { accept: 'text/html,text/markdown,*/*' });
    summaryItems = summaryResponse.ok ? parseGrokBuildSummary(summaryResponse.text) : [];
  }
  const summary = {
    sourceId: source.summary.sourceId, requestedUrl: summaryResponse.url, finalUrl: summaryResponse.finalUrl,
    status: summaryResponse.status, ok: summaryResponse.ok, itemCount: summaryItems.length, items: summaryItems,
    error: !summaryResponse.ok ? summaryResponse.error : (summaryItems.length === 0 ? '总表解析得到 0 条价格' : null),
  };

  const indexResponse = await fetchWithTimeout(source.modelIndex.url, { accept: 'text/plain,text/markdown,*/*' });
  const links = indexResponse.ok ? parseGrokBuildModelIndex(indexResponse.text) : [];
  const index = {
    sourceId: source.modelIndex.sourceId, requestedUrl: indexResponse.url, finalUrl: indexResponse.finalUrl,
    status: indexResponse.status, ok: indexResponse.ok, linkCount: links.length, links,
    error: !indexResponse.ok ? indexResponse.error : (links.length === 0 ? '索引解析得到 0 个模型专页' : null),
  };

  const pages = [];
  for (const link of links) {
    const response = await fetchWithTimeout(link.url, { accept: 'text/html' });
    let parsed = null;
    let error = response.ok ? null : response.error;
    if (response.ok) {
      try {
        parsed = parseGrokBuildModelPage(response.text, link.slug);
        if (!response.finalUrl || !response.finalUrl.startsWith(source.modelPage.urlPrefix)) {
          error = `专页最终 URL 不在登记前缀内：${response.finalUrl}`;
        }
      } catch (e) {
        error = e.message;
      }
    }
    pages.push({
      ...link, status: response.status, ok: response.ok, finalUrl: response.finalUrl, error,
      needsReview: Boolean(parsed && !parsed.hasPriceTable), modelId: parsed?.modelId || null,
      hasPriceTable: parsed?.hasPriceTable || false, rows: parsed?.rows || [], pricingText: parsed?.pricingText || '',
    });
  }

  const result = {
    product: 'cursor', checkedAt: utcTodayIso(), summary, index, pages,
    ok: !summary.error && !index.error && pages.every((page) => !page.error),
    note: 'needsReview=true 表示专页未取得 HTML 价格表，应继续阅读正文明确价格/倍率并回退总表；不代表模型不存在。',
  };
  fs.writeFileSync(path.join(dir, 'cursor.json'), JSON.stringify(result, null, 2), 'utf8');
  console.log(`Cursor 产品扫描：总表 ${summary.itemCount} 条，索引 ${index.linkCount} 个专页，专页成功 ${pages.filter((p) => p.ok && !p.error).length}，需正文复核 ${pages.filter((p) => p.needsReview).length}，输出 ${path.join(dir, 'cursor.json')}`);
  return result;
}

// ───────────────────── 参考源第一方判定与取价 ─────────────────────

export function hostnameOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}

export function domainMatches(host, allowedDomains) {
  if (!host) return false;
  return (allowedDomains || []).some((d) => host === d || host.endsWith('.' + d));
}

export function isFirstPartyLiteLLM(key, entry, vendorConf) {
  if (!entry || typeof entry !== 'object') return { ok: false, reason: '条目不存在或不是对象' };
  const fp = (vendorConf && vendorConf.firstParty) || {};
  if (!fp.litellmProviders || !fp.litellmProviders.includes(entry.litellm_provider)) {
    return { ok: false, reason: `litellm_provider=${entry.litellm_provider} 不在第一方白名单（非转售白名单拒绝）` };
  }
  if (/coding-plan|token-plan/i.test(key) || /coding-plan|token-plan/i.test(entry.litellm_provider || '')) {
    return { ok: false, reason: '套餐 plan 条目，不是按量价' };
  }
  if (fp.litellmKeyModelPrefix) {
    const modelPart = key.includes('/') ? key.split('/').slice(1).join('/') : key;
    const stripped = modelPart.replace(/^(?:global|us|eu)\./i, '');
    if (!stripped.toLowerCase().startsWith(fp.litellmKeyModelPrefix.toLowerCase()) && !modelPart.toLowerCase().includes(`.${fp.litellmKeyModelPrefix.toLowerCase()}`)) {
      return { ok: false, reason: `云托管平台键名但不是厂商自有模型前缀 ${fp.litellmKeyModelPrefix}（属于托管第三方模型）` };
    }
  }
  if (entry.source) {
    const host = hostnameOf(entry.source);
    if (!domainMatches(host, fp.litellmSourceDomains)) {
      return { ok: false, reason: `row.source 域名 ${host} 不属于官方域名白名单（${(fp.litellmSourceDomains || []).join('/')}）` };
    }
  }
  return { ok: true, sourceMissing: !entry.source };
}

export function isFirstPartyModelsDev(fullKey, entry, vendorConf) {
  if (!entry || typeof entry !== 'object') return { ok: false, reason: '条目不存在或不是对象' };
  const fp = (vendorConf && vendorConf.firstParty) || {};
  const prov = fullKey.split('/')[0];
  if (!fp.modelsDevProviders || !fp.modelsDevProviders.includes(prov)) {
    return { ok: false, reason: `models.dev 提供商前缀 ${prov} 不在第一方白名单（转售/云托管/-cn 区域站不混作默认全球站）` };
  }
  if (/coding-plan|token-plan/i.test(fullKey)) return { ok: false, reason: '套餐 plan 条目' };
  if (!entry.cost || (entry.cost.input === 0 && entry.cost.output === 0)) {
    return { ok: false, reason: 'input/output 为 0 或缺 cost（疑似套餐内免费额度而非按量牌价）' };
  }
  return { ok: true };
}

export function litellmPerMillion(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  return Number((Number(value) * 1e6).toFixed(6));
}

/** 按 CSV tier 选参考源字段；不支持的档位显式返回 comparable=false，避免拿短上下文价比长上下文目标价。 */
export function referenceFieldsForRow(row, baseAbove) {
  switch (row.tier) {
    case 'standard':
      return { comparable: true, kind: 'standard', litellmSuffix: '', label: '标准基础档' };
    case 'fast':
      return { comparable: true, kind: 'fast', litellmSuffix: '_priority', label: 'Fast/_priority 档' };
    case 'peak':
      return { comparable: true, kind: 'peak', litellmSuffix: '', label: '峰时档（注意 models.dev 常写谷值）' };
    case 'long-context':
      if (baseAbove === '272000') return { comparable: true, kind: 'long', litellmSuffix: '_above_272k_tokens', label: '>272k 长上下文' };
      return { comparable: false, reason: `基础行门槛为 ${baseAbove || '未知'}，参考源无该阈值的通用字段，跳过数值比对`, kind: 'long', litellmSuffix: null };
    case 'fast-long-context':
      if (baseAbove === '272000') return { comparable: true, kind: 'fast-long', litellmSuffix: '_above_272k_tokens_priority', label: 'Fast + >272k 长上下文' };
      return { comparable: false, reason: `Fast 长上下文门槛 ${baseAbove || '未知'} 无对应通用参考字段`, kind: 'fast-long', litellmSuffix: null };
    default:
      return { comparable: false, reason: `tier=${row.tier} 为特殊固定档/峰谷档，不套用基础档字段比对`, kind: row.tier, litellmSuffix: null };
  }
}

function litellmPrices(row, suffix) {
  return {
    input: litellmPerMillion(row[`input_cost_per_token${suffix}`]),
    output: litellmPerMillion(row[`output_cost_per_token${suffix}`]),
    cache_read: litellmPerMillion(row[`cache_read_input_token_cost${suffix}`]),
    cache_write: litellmPerMillion(row[`cache_creation_input_token_cost${suffix}`]),
  };
}

function modelsDevPrices(entry) {
  const c = entry.cost || {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const hasTiers = Array.isArray(c.tiers) && c.tiers.length > 0 || Boolean(entry.context_over_200k) || Boolean(c.context_over_200k);
  return {
    prices: { input: num(c.input), output: num(c.output), cache_read: num(c.cache_read), cache_write: num(c.cache_write) },
    hasExtraTiers: hasTiers,
    lastUpdated: entry.last_updated || null,
    lastUpdatedEqualsRelease: Boolean(entry.last_updated && entry.last_updated === entry.release_date),
  };
}

/** models.dev 长上下文 tier 提取：按基础门槛 size 匹配 cost.tiers，或专用 context_over_200k。 */
export function modelsDevLongPrices(entry, baseAbove) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const tiers = Array.isArray(entry?.cost?.tiers) ? entry.cost.tiers : [];
  const threshold = Number(baseAbove);
  const match = tiers.find((t) => Number(t?.tier?.size ?? t?.size) === threshold || Number(t?.tier?.size ?? t?.size) === threshold + 1);
  if (match) {
    return {
      prices: { input: num(match.input), output: num(match.output), cache_read: num(match.cache_read), cache_write: num(match.cache_write) },
      sourceLabel: `cost.tiers(size=${match?.tier?.size ?? match?.size})`,
    };
  }
  const over200 = entry?.cost?.context_over_200k || entry?.context_over_200k;
  if (over200 && threshold >= 199999 && threshold <= 200001) {
    return {
      prices: { input: num(over200.input), output: num(over200.output), cache_read: num(over200.cache_read), cache_write: num(over200.cache_write) },
      sourceLabel: 'context_over_200k',
    };
  }
  return null;
}

function csvPartState(row, part) {
  const mode = row[`${part}_mode`];
  if (mode === 'fixed') return { mode, value: Number(row[`${part}_usd_per_million`]) };
  return { mode, value: null };
}

/** 比较 CSV mode+value 与参考数字（仅作提示，不产出自动替换值，避免把 null/0 误改）。 */
export function comparePartForHint(csvRow, part, refValue) {
  const cur = csvPartState(csvRow, part);
  if (cur.mode === 'fixed') {
    if (refValue === null) return { same: false, kind: 'reference-null-vs-fixed', text: `${part}: CSV fixed ${cur.value} vs 参考未给数字` };
    if (Math.abs(cur.value - refValue) <= 1e-9) return { same: true };
    return { same: false, kind: 'price-diff', text: `${part}: CSV ${cur.value} vs 参考 ${refValue}` };
  }
  if (cur.mode === 'unpriced') {
    if (refValue === null) return { same: true };
    if (refValue === 0) return { same: false, kind: 'semantic-null-vs-zero', text: `${part}: CSV unpriced（未定价）vs 参考 0（参考源常把未列项补 0，勿当免费）` };
    return { same: false, kind: 'reference-priced-vs-unpriced', text: `${part}: CSV unpriced vs 参考有值 ${refValue}` };
  }
  // same_as_input
  if (refValue === null || (cur.mode === 'same_as_input' && refValue === csvPartState(csvRow, 'input').value)) {
    return { same: true, note: 'same_as_input 与参考 "-" / 同输入价口径一致' };
  }
  return { same: false, kind: 'semantic-same-as-input', text: `${part}: CSV same_as_input（随输入 ${csvPartState(csvRow, 'input').value}）vs 参考数字 ${refValue}` };
}

// ───────────────────── 参考源加载（带缓存时效保护） ─────────────────────

async function loadReferenceJson({ name, url, cacheDir, useCache, maxCacheHours, localFile }) {
  if (localFile) {
    const text = fs.readFileSync(localFile, 'utf8');
    return { data: JSON.parse(text), meta: { fromLocalFile: localFile, fetchedFromNetwork: false } };
  }
  const file = cacheDir ? path.join(cacheDir, `${name}.json`) : null;
  if (file && useCache && fs.existsSync(file)) {
    const stat = fs.statSync(file);
    const ageHours = (Date.now() - stat.mtimeMs) / 3_600_000;
    if (ageHours <= maxCacheHours) {
      return { data: JSON.parse(fs.readFileSync(file, 'utf8')), meta: { fromCache: file, cacheAgeHours: Number(ageHours.toFixed(2)), fetchedFromNetwork: false } };
    }
  }
  const r = await fetchWithTimeout(url, { accept: 'application/json,*/*', timeoutMs: 45000 });
  if (!r.ok) {
    if (file && fs.existsSync(file)) {
      const stat = fs.statSync(file);
      const ageHours = (Date.now() - stat.mtimeMs) / 3_600_000;
      return { data: JSON.parse(fs.readFileSync(file, 'utf8')), meta: { fromCache: file, cacheAgeHours: Number(ageHours.toFixed(2)), warning: `联网下载失败（${r.error}），回退使用缓存文件，请注意其时效` } };
    }
    throw new Error(`${name} 下载失败：${r.error}`);
  }
  if (file) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(file, r.text, 'utf8');
  }
  return { data: JSON.parse(r.text), meta: { fromLocalFile: null, fetchedFromNetwork: true, finalUrl: r.finalUrl, cacheWritten: file } };
}

// ───────────────────── 参考源对照报告 ─────────────────────

export async function analyzeReferences({ rows, coverage, sources, litellm, modelsDev, asOf = utcTodayIso(), refsMeta = null }) {
  const vendorById = new Map(coverage.vendors.map((v) => [v.vendor, v]));
  const byPriceId = new Map(rows.map((r) => [r.price_id, r]));
  // 基础行反查（用于目标行找 long_context_above）
  const baseAboveByTarget = new Map();
  for (const r of rows) if (r.long_context_target_price_id) baseAboveByTarget.set(r.long_context_target_price_id, r.long_context_above);

  const modelOverrides = (sources.modelOverrides && typeof sources.modelOverrides === 'object') ? sources.modelOverrides : {};
  const items = [];
  let historicalSourceMissing = 0;

  const priceIdOverrides = (sources.priceIdOverrides && typeof sources.priceIdOverrides === 'object') ? sources.priceIdOverrides : {};
  const referenceEvidence = (sources.referenceEvidence && typeof sources.referenceEvidence === 'object') ? sources.referenceEvidence : {};
  const readMdEntry = (fullKey) => {
    if (typeof fullKey !== 'string' || !fullKey.includes('/')) {
      throw new Error(`models.dev 参考键必须带 provider/ 前缀（当前配置为 "${fullKey}"）`);
    }
    const slash = fullKey.indexOf('/');
    return modelsDev?.[fullKey.slice(0, slash)]?.models?.[fullKey.slice(slash + 1)];
  };

  for (const row of rows) {
    const vConf = vendorById.get(row.vendor) || { firstParty: {} };
    // priceIdOverrides 精确按行覆盖优先于 modelOverrides（避免同 model 跨 product 互相影响）
    const ov = priceIdOverrides[row.price_id] || modelOverrides[row.model] || {};
    const baseAbove = row.long_context_target_price_id ? row.long_context_above : baseAboveByTarget.get(row.price_id) || '';
    const refFields = referenceFieldsForRow(row, baseAbove);

    const rowBaseOv = (ov.byRegion && ov.byRegion[row.region]) ? { ...ov, ...ov.byRegion[row.region] } : ov;

    // 找 LiteLLM 候选键：显式 override 优先，否则按第一方 provider 前缀与裸键尝试
    let lKeys = [];
    if (Array.isArray(rowBaseOv.litellm) && rowBaseOv.litellm.length) lKeys = [...rowBaseOv.litellm];
    else {
      for (const p of (vConf.firstParty?.litellmProviders || [])) lKeys.push(`${p}/${row.model}`);
      lKeys.push(row.model);
    }
    const lSeen = new Set();
    const lFound = [];
    const lRejected = [];
    for (const k of lKeys) {
      if (lSeen.has(k)) continue;
      lSeen.add(k);
      const e = litellm[k];
      if (!e) continue;
      const chk = isFirstPartyLiteLLM(k, e, vConf);
      if (chk.ok) lFound.push({ key: k, entry: e, sourceMissing: chk.sourceMissing });
      else lRejected.push({ key: k, reason: chk.reason });
    }

    // 找 models.dev 候选键
    let mKeys = [];
    if (Array.isArray(rowBaseOv.modelsDev) && rowBaseOv.modelsDev.length) mKeys = [...rowBaseOv.modelsDev];
    else {
      for (const p of (vConf.firstParty?.modelsDevProviders || [])) {
        const prefix = row.region === 'cn' && !p.endsWith('-cn') ? `${p}-cn` : p;
        mKeys.push(`${prefix}/${row.model}`);
      }
    }
    const mFound = [];
    const mRejected = [];
    for (const k of mKeys) {
      const e = readMdEntry(k);
      if (!e) continue;
      const chk = isFirstPartyModelsDev(k, e, vConf);
      if (chk.ok) mFound.push({ key: k, entry: e });
      else mRejected.push({ key: k, reason: chk.reason });
    }

    const lPrimary = lFound[0] || null;
    const mPrimary = mFound[0] || null;

    const lDiffs = [];
    const mDiffs = [];
    let lCompared = false;
    let mCompared = false;
    const skipReasons = [];
    const isFastTier = row.tier === 'fast' || row.tier === 'fast-long-context';

    // 1) LiteLLM 数值比对：仅在 refFields 判定可比且参考行确有对应字段时进行
    if (!refFields.comparable) {
      skipReasons.push(refFields.reason || '当前档位不套用通用参考字段比对');
    } else if (lPrimary) {
      const lp = litellmPrices(lPrimary.entry, refFields.litellmSuffix || '');
      if (lp.input === null || lp.output === null) {
        skipReasons.push(`LiteLLM ${lPrimary.key} 无 ${refFields.label} 对应数值字段（参考源未按该 tier 记录），跳过 LiteLLM 数值比对`);
      } else {
        lCompared = true;
        for (const part of ['input', 'output', 'cache_read', 'cache_write']) {
          const c = comparePartForHint(row, part, lp[part]);
          if (!c.same) lDiffs.push(c.text);
        }
      }
    }

    // 2) models.dev 数值比对：独立按自身结构判断（long-context 读 cost.tiers / context_over_200k，不受 LiteLLM comparable 门控）
    if (mPrimary) {
      if (row.tier === 'long-context') {
        const ml = modelsDevLongPrices(mPrimary.entry, baseAbove);
        if (ml) {
          mCompared = true;
          for (const part of ['input', 'output', 'cache_read', 'cache_write']) {
            const c = comparePartForHint(row, part, ml.prices[part]);
            if (!c.same) mDiffs.push(`${c.text} [比对对象 ${ml.sourceLabel}]`);
          }
        } else {
          skipReasons.push(`models.dev ${mPrimary.key} 无匹配门槛 ${baseAbove || '未知'} 的 cost.tiers / context_over_200k 分档，跳过 models.dev 长上下文比对`);
        }
      } else if (isFastTier) {
        skipReasons.push('models.dev cost 未区分 Fast 速度档，跳过 models.dev Fast 数值比对');
      } else if (row.tier === 'peak') {
        skipReasons.push('models.dev 基础档常为谷值，不对 tier=peak 直接比对 models.dev 顶层数值');
      } else if (row.tier === 'standard') {
        mCompared = true;
        const mp = modelsDevPrices(mPrimary.entry);
        for (const part of ['input', 'output', 'cache_read', 'cache_write']) {
          const c = comparePartForHint(row, part, mp.prices[part]);
          if (!c.same) mDiffs.push(c.text);
        }
      } else {
        skipReasons.push(`tier=${row.tier} 为特殊固定档/时段档，跳过 models.dev 顶层数值比对`);
      }
    }
    const tierSkipNote = skipReasons.length ? skipReasons.join('；') : null;

    // 3) 历史第一方来源断链检查：优先按 referenceEvidence 的 price_id 精确绑定键复核，避免别名键顶替或跨产品 override 误判
    const isRefEvidence = row.source_page_role === 'reference-first-party';
    const citesLitellm = row.source_url.includes('model_prices_and_context_window.json') || row.source_url.includes('litellm');
    const citesModelsDev = row.source_url.includes('models.dev');
    let historicalMissingDetail = null;

    if (isRefEvidence && citesLitellm) {
      const bind = referenceEvidence[row.price_id]?.litellmKey || null;
      let targetKeys = [];
      if (bind) targetKeys = [bind];
      else {
        // 尝试从 note 中写的“LiteLLM 第一方行 <键>”解析精确键
        const noteM = (row.note || '').match(/LiteLLM 第一方行\s+([^\s，,（）()]+)/);
        if (noteM) {
          const rawK = noteM[1].replace(/[。.;；]+$/, '');
          if (rawK.includes(':')) {
            const [prov, mid] = rawK.split(/:(.+)/).slice(0, 2);
            if (mid) targetKeys = [mid, `${prov}/${mid}`].filter((k) => litellm[k] && litellm[k].litellm_provider === prov);
          } else targetKeys = [rawK];
        }
      }
      const checkKeys = targetKeys.length ? targetKeys : lKeys;
      const hit = checkKeys
        .map((k) => ({ k, entry: litellm[k] }))
        .find(({ k, entry }) => entry && isFirstPartyLiteLLM(k, entry, vConf).ok);

      if (!hit) {
        historicalSourceMissing++;
        historicalMissingDetail = `CSV 引用 LiteLLM 历史证据，但在当前 LiteLLM 快照中未找到通过第一方校验的绑定参考行（核查键：${checkKeys.join(', ')}${bind ? ' [referenceEvidence 绑定]' : ''}）`;
      } else {
        const baseP = litellmPrices(hit.entry, '');
        const tierSuffix = row.tier === 'fast' ? '_priority'
          : row.tier === 'long-context' && baseAbove === '272000' ? '_above_272k_tokens'
          : row.tier === 'fast-long-context' && baseAbove === '272000' ? '_above_272k_tokens_priority' : '';
        const tierP = tierSuffix ? litellmPrices(hit.entry, tierSuffix) : baseP;
        if (baseP.input === null || baseP.output === null || tierP.input === null || tierP.output === null) {
          historicalSourceMissing++;
          historicalMissingDetail = `LiteLLM 绑定参考行 ${hit.key} 缺少基础或该档位（后缀 "${tierSuffix}"）输入/输出价格字段（行内容已变更）`;
        }
      }
    } else if (isRefEvidence && citesModelsDev) {
      const bindKey = referenceEvidence[row.price_id]?.modelsDevKey || null;
      const checkKeys = bindKey ? [bindKey] : mKeys;
      const hit = checkKeys
        .map((k) => ({ k, entry: readMdEntry(k) }))
        .find(({ k, entry }) => entry && isFirstPartyModelsDev(k, entry, vConf).ok);
      if (!hit || hit.entry.cost?.input == null || hit.entry.cost?.output == null) {
        historicalSourceMissing++;
        historicalMissingDetail = `CSV 引用 models.dev 历史证据，但在当前快照中未找到有效且通过第一方校验的绑定行（核查键：${checkKeys.join(', ')}）`;
      }
    }

    items.push({
      price_id: row.price_id,
      product: row.product, model: row.model, tier: row.tier,
      csvSourceKind: row.source_kind, checkedAt: row.checked_at, lifecycle: row.lifecycle,
      litellmHit: lPrimary ? { key: lPrimary.key, prices: litellmPrices(lPrimary.entry, refFields.litellmSuffix || ''), source: lPrimary.entry.source || null, multipleHits: lFound.length > 1, rejectedCandidates: lRejected.length } : null,
      modelsDevHit: mPrimary ? { key: mPrimary.key, ...modelsDevPrices(mPrimary.entry), multipleHits: mFound.length > 1 } : null,
      referenceNumericCompared: (lCompared || mCompared),
      litellmDiffs: lDiffs, modelsDevDiffs: mDiffs,
      tierSkipNote,
      overrideNote: ov.note || null,
      historicalMissingDetail,
      referenceFound: Boolean(lPrimary || mPrimary),
    });
  }

  // 本地发布校验（格式 + 行级 checked_at 新鲜度 + vendorChecks 覆盖新鲜度）
  // 注意：probe 调用方传入 csvText 更直接；此处如果 rows 由 CSV 解析而来，直接根据行规则做新鲜度与覆盖摘要，避免再序列化误差
  const staleRows = rows.filter((r) => {
    if (!isValidIsoDate(r.checked_at)) return true;
    const age = daysBetween(r.checked_at, asOf);
    return age < 0 || age > 30;
  });
  const coverageGaps = [];
  for (const v of coverage.vendors.filter((x) => x.required === true)) {
    const chk = (coverage.vendorChecks || {})[v.vendor];
    if (!chk || !isValidIsoDate(chk.checkedAt || '') || daysBetween(chk.checkedAt, asOf) < 0 || daysBetween(chk.checkedAt, asOf) > 30 || !Array.isArray(chk.modelsSeen) || chk.modelsSeen.length === 0) {
      coverageGaps.push(v.vendor);
    }
  }

  const summary = {
    totalRows: rows.length,
    staleOrInvalidCheckedAtRows: staleRows.length,
    vendorCoverageGaps: coverageGaps,
    historicalSourceMissing,
    referenceDisagreeRows: items.filter((i) => i.litellmDiffs.length > 0 || i.modelsDevDiffs.length > 0).length,
    referenceNotFoundRows: items.filter((i) => !i.referenceFound).length,
    referenceSkippedTierRows: items.filter((i) => i.tierSkipNote && i.referenceFound).length,
  };

  return { asOf, summary, staleRowIds: staleRows.map((r) => r.price_id), items, refsMeta };
}

export function renderMarkdownReport(analysis, { all = false } = {}) {
  const { summary, items, asOf } = analysis;
  const lines = [
    '# 价卡核查报告（只读探针）', '',
    `- 核对基准日（as-of）：${asOf}`,
    '- 主源：price-card.csv 每行记录的官方证据（`official` / `official-secondary`）。',
    '- 参考源：LiteLLM 与 models.dev **仅作变化线索和历史证据复核**，参考源数值不一致**不会**被自动写入 CSV，也不会把参考源当作当前官方价。', '',
    '## 概览（口径精确，不混计）', '',
    '| 指标 | 数量 | 是否触发 `--check` 失败 |',
    '| --- | --- | --- |',
    `| CSV 总行数 | ${summary.totalRows} | — |`,
    `| checked_at 过期/异常行 | ${summary.staleOrInvalidCheckedAtRows} | **是** |`,
    `| 厂商覆盖核查缺口 | ${summary.vendorCoverageGaps.length}（${summary.vendorCoverageGaps.join(', ') || '无'}） | **是** |`,
    `| 引用参考源的历史行证据断链/失效 | ${summary.historicalSourceMissing} | **是** |`,
    `| 参考源数值或语义提示差异（主源为官方时不直接改） | ${summary.referenceDisagreeRows} | 否（人工判断是否调价） |`,
    `| 参考源未找到对应第一方行（提示） | ${summary.referenceNotFoundRows} | 否 |`,
    `| 因档位特殊跳过数值比对（提示） | ${summary.referenceSkippedTierRows} | 否 |`, '',
  ];

  if (summary.staleOrInvalidCheckedAtRows) {
    lines.push('## checked_at 过期/异常行', '', ...analysis.staleRowIds.map((id) => `- ${id}`), '');
  }
  const histBad = items.filter((i) => i.historicalMissingDetail);
  if (histBad.length) {
    lines.push('## 历史参考证据断链（必须复核）', '', ...histBad.map((i) => `- ${i.price_id}：${i.historicalMissingDetail}`), '');
  }

  const diffs = items.filter((i) => i.litellmDiffs.length || i.modelsDevDiffs.length);
  if (diffs.length) {
    lines.push('## 参考源差异提示（只列不一致项，供判断是否官方调价）', '');
    for (const i of diffs) {
      lines.push(`### ${i.price_id}（CSV 来源：${i.csvSourceKind}，核对 ${i.checkedAt}）`);
      if (i.litellmDiffs.length) lines.push(`- LiteLLM ${i.litellmHit?.key}：${i.litellmDiffs.join('；')}`);
      if (i.modelsDevDiffs.length) lines.push(`- models.dev ${i.modelsDevHit?.key}：${i.modelsDevDiffs.join('；')}${i.modelsDevHit?.hasExtraTiers ? '（注：该条另有 cost.tiers/context_over_200k 多档结构，顶层只是基础档）' : ''}`);
      if (i.overrideNote) lines.push(`- 档位/映射提示：${i.overrideNote}`);
      lines.push('');
    }
  }

  const notes = items.filter((i) => (i.tierSkipNote || i.overrideNote || i.litellmHit?.multipleHits || i.litellmHit?.rejectedCandidates || (i.modelsDevHit && i.modelsDevHit.lastUpdatedEqualsRelease)) && !i.historicalMissingDetail);
  if (notes.length) {
    lines.push('## 参考源口径与数据质量提示（不改变价格）', '');
    const list = all ? notes : notes.slice(0, 40);
    for (const i of list) {
      const tags = [];
      if (i.tierSkipNote) tags.push(i.tierSkipNote);
      if (i.overrideNote) tags.push(i.overrideNote);
      if (i.litellmHit?.multipleHits) tags.push(`LiteLLM 有 ${i.litellmHit.key} 多个第一方候选键，比对使用首个，已核对来源域名`);
      if (i.litellmHit?.rejectedCandidates) tags.push(`排除了 ${i.litellmHit.rejectedCandidates} 个非第一方同名 LiteLLM 键（转售/来源域名不符）`);
      if (i.modelsDevHit?.lastUpdatedEqualsRelease) tags.push(`models.dev ${i.modelsDevHit.key} 的 last_updated 等于 release_date（发布日，非核价日）`);
      lines.push(`- ${i.price_id}：${tags.join('；')}`);
    }
    if (!all && notes.length > list.length) lines.push(`- …其余 ${notes.length - list.length} 条提示省略（加 --all 展开）`);
    lines.push('');
  }

  lines.push('## 下一步（人工/Agent 决策，不由脚本自动改价）', '',
    '1. 参考源与 CSV 不一致时，先重新打开该 CSV 行的官方 `source_url`（或 `--official-snippets`）核对当前官方牌价与档位；只有官方证据支持时才改 CSV。',
    '2. 官方页未列该型号时按更新 Rule 的四级降级链处理（专页 HTML 表 → 专页正文明确倍率 → 总表 → 次级官方/历史第一方），不要直接删行或填 0。',
    '3. 每轮用 `--vendor-scan <目录>` 看官方页面新增型号与 CSV 未见型号，人工确认后更新 `config/coverage.json` 的 `vendorChecks`。');
  return lines.join('\n') + '\n';
}

// ───────────────────── --discover ─────────────────────

export function discoverModel(query, { litellm, modelsDev, coverage }) {
  const q = String(query).toLowerCase();
  const results = [];
  for (const [key, entry] of Object.entries(litellm || {})) {
    if (key === 'sample_spec' || !key.toLowerCase().includes(q)) continue;
    // 匹配所有厂商配置看哪一家第一方白名单接受
    let verdict = { ok: false, reason: '无匹配厂商配置' };
    for (const v of coverage.vendors) {
      const c = isFirstPartyLiteLLM(key, entry, v);
      if (c.ok) { verdict = { ok: true, vendor: v.vendor, reason: 'provider 与来源域名/模型前缀均符合该厂商第一方白名单（仍需打开官方页核实当前价）' }; break; }
      verdict = { ok: false, reason: c.reason };
    }
    const perM = (x) => litellmPerMillion(x);
    const inP = perM(entry.input_cost_per_token);
    const outP = perM(entry.output_cost_per_token);
    results.push({
      source: 'litellm', key, provider: entry.litellm_provider, firstParty: verdict.ok, vendor: verdict.vendor || null, reason: verdict.reason,
      label: verdict.ok ? '[第一方候选-仍需官方页核实]' : (inP === 0 && outP === 0 ? '[零价/非按量或转售]' : '[非第一方/转售/来源不符]'),
      input: inP, output: outP, cacheRead: perM(entry.cache_read_input_token_cost), cacheWrite: perM(entry.cache_creation_input_token_cost),
      sourceUrl: entry.source || null,
    });
  }
  for (const [prov, group] of Object.entries(modelsDev || {})) {
    for (const [mid, entry] of Object.entries(group.models || {})) {
      const full = `${prov}/${mid}`;
      if (!full.toLowerCase().includes(q)) continue;
      let verdict = { ok: false, reason: '非白名单提供商前缀' };
      for (const v of coverage.vendors) {
        const c = isFirstPartyModelsDev(full, entry, v);
        if (c.ok) { verdict = { ok: true, vendor: v.vendor, reason: 'provider 与来源域名/模型前缀均符合该厂商第一方白名单（仍需打开官方页核实当前价）' }; break; }
        verdict = { ok: false, reason: c.reason };
      }
      results.push({
        source: 'models.dev', key: full, provider: prov, firstParty: verdict.ok, vendor: verdict.vendor || null, reason: verdict.reason,
        label: verdict.ok ? '[第一方候选-注意 last_updated 常等于发布日]' : '[非第一方/转售/套餐行]',
        input: entry.cost?.input ?? null, output: entry.cost?.output ?? null, cacheRead: entry.cost?.cache_read ?? null, cacheWrite: entry.cost?.cache_write ?? null,
        lastUpdated: entry.last_updated || null, lastUpdatedEqualsRelease: Boolean(entry.last_updated && entry.last_updated === entry.release_date),
        hasTiers: Boolean(entry.cost?.tiers || entry.context_over_200k || entry.cost?.context_over_200k),
      });
    }
  }
  results.sort((a, b) => Number(b.firstParty) - Number(a.firstParty));
  return results;
}

// ───────────────────── --official-snippets ─────────────────────

export async function fetchOfficialSnippets(dir, { rows, sources }) {
  const pagesDir = path.join(dir, 'pages');
  const snipDir = path.join(dir, 'snippets');
  fs.mkdirSync(pagesDir, { recursive: true });
  fs.mkdirSync(snipDir, { recursive: true });

  // 普通网页 URL 与参考源 JSON URL 分开处理
  const urls = [...new Set(rows.map((r) => r.source_url))];
  const pageCache = new Map();
  for (const url of urls) {
    if (url.endsWith('.json') || url.includes('model_prices_and_context_window') || url.includes('models.dev/api.json')) continue;
    const r = await fetchWithTimeout(url, { accept: 'text/markdown,text/html,*/*' });
    const raw = r.text || '';
    // Markdown 或 HTML：保留可读文本（HTML 剥 script/style，但把表格单元用 | 连接）
    const text = raw.includes('<table') || raw.trimStart().startsWith('<') ? htmlTablesToReadableText(raw) : raw;
    pageCache.set(url, { ...r, readableText: text, raw });
    const slug = slugForUrl(url);
    fs.writeFileSync(path.join(pagesDir, `${slug}.txt`), text, 'utf8');
  }

  const litRef = rows.find((r) => r.source_url.includes('model_prices_and_context_window'));
  let litData = null;
  if (litRef) {
    const r = await fetchWithTimeout(sources.sources.litellm.url, { accept: 'application/json,*/*', timeoutMs: 45000 });
    if (r.ok) litData = JSON.parse(r.text);
  }

  for (const row of rows) {
    const key = row.price_id.replace(/[^A-Za-z0-9._-]+/g, '_');
    const parts = [`# ${row.price_id}`, '', `- CSV 当前记录：input=${row.input_mode}:${row.input_usd_per_million || '-'} output=${row.output_mode}:${row.output_usd_per_million || '-'} cache_read=${row.cache_read_mode}:${row.cache_read_usd_per_million || '-'} cache_write=${row.cache_write_mode}:${row.cache_write_usd_per_million || '-'}`, `- source_kind=${row.source_kind} page_role=${row.source_page_role} checked_at=${row.checked_at}`, `- source_url=${row.source_url}`, ''];
    const page = pageCache.get(row.source_url);
    if (page) {
      parts.push(`页面抓取状态：${page.status}，${page.contentType}，最终 URL=${page.finalUrl}${page.error ? '，错误=' + page.error : ''}`, '');
      const windows = extractWindowsAroundModel(page.readableText, row);
      parts.push(windows.length ? windows.map((w, i) => `## 片段 ${i + 1}\n\n${w}`).join('\n\n') : '未在页面可读文本中匹配到型号名；请直接打开 source_url 或用浏览器/网页工具核查（也可能是客户端 MDX 渲染页）。');
    } else if (litData) {
      const modelId = row.model;
      const hits = Object.entries(litData).filter(([k, v]) => (k === modelId || k.endsWith('/' + modelId)) && v && typeof v === 'object');
      parts.push('LiteLLM 相关键行（仅摘录该型号键，完整第一方判定见 probe 报告）：', '```json', JSON.stringify(Object.fromEntries(hits.slice(0, 10)), null, 2), '```');
    }
    fs.writeFileSync(path.join(snipDir, `${key}.txt`), parts.join('\n'), 'utf8');
  }
  console.log(`已抓取 ${pageCache.size} 个官方/证据页面并生成 ${rows.length} 份型号片段到 ${path.resolve(snipDir)}（未修改 CSV）。`);
  return 0;
}

function htmlTablesToReadableText(raw) {
  // 去脚本样式；把表格行转成 ` | ` 分隔文本；如果是 Markdown 内嵌 HTML 表，直接 cleanHtmlText 即可保留 Markdown pipe
  if (!raw.trimStart().startsWith('<')) return cleanHtmlText(raw);
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<\/(tr|p|div|h[1-6]|li)>/gi, '\n')
    .split('\n')
    .map((line) => cleanHtmlText(line))
    .filter(Boolean)
    .join('\n');
}

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export function extractWindowsAroundModel(text, row, { radius = 700, maxWindows = 3 } = {}) {
  const needles = [...new Set([row.model, row.display_name].filter(Boolean).filter((s) => s.length >= 4))];
  const spans = [];
  for (const needle of needles) {
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRe(needle)}(?![A-Za-z0-9])`, 'gi');
    for (const m of text.matchAll(re)) spans.push([m.index, m.index + needle.length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1] + 100) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged.slice(0, maxWindows).map(([s, e]) => text.slice(Math.max(0, s - radius), Math.min(text.length, e + radius)));
}

// ───────────────────── CLI ─────────────────────

export function parseArgs(argv) {
  const o = {
    mode: 'report', dir: null, check: false, json: false, all: false,
    cache: null, useCache: false, useCacheHours: 6, litellmFile: null, modelsDevFile: null, asOf: utcTodayIso(), discover: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') o.check = true;
    else if (a === '--json') o.json = true;
    else if (a === '--all') o.all = true;
    else if (a === '--use-cache') o.useCache = true;
    else if (a === '--vendor-scan') { o.mode = 'vendor-scan'; o.dir = argv[++i]; }
    else if (a === '--product-scan') { o.mode = 'product-scan'; o.dir = argv[++i]; }
    else if (a === '--official-snippets') { o.mode = 'official-snippets'; o.dir = argv[++i]; }
    else if (a === '--discover') { o.mode = 'discover'; o.discover = argv[++i]; }
    else if (a === '--cache') o.cache = argv[++i];
    else if (a === '--use-cache-hours') o.useCacheHours = Number(argv[++i]);
    else if (a === '--litellm-file') o.litellmFile = argv[++i];
    else if (a === '--models-dev-file') o.modelsDevFile = argv[++i];
    else if (a === '--as-of') o.asOf = argv[++i];
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`未知参数：${a}`);
  }
  if (o.mode === 'vendor-scan' && !o.dir) throw new Error('--vendor-scan 需要一个输出缓存目录');
  if (o.mode === 'product-scan' && !o.dir) throw new Error('--product-scan 需要一个输出缓存目录');
  if (o.mode === 'official-snippets' && !o.dir) throw new Error('--official-snippets 需要一个输出缓存目录');
  return o;
}

export async function main(argv = process.argv.slice(2), { repo = REPO } = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { console.error(`参数错误：${e.message}`); return 1; }
  if (opts.help) {
    console.log('用法见脚本文件头注释：node scripts/probe.mjs [--check] [--vendor-scan <目录>] [--product-scan <目录>] [--official-snippets <目录>] [--discover <模型ID>]');
    return 0;
  }

  const repoFiles = loadRepoFiles(repo);
  const { coverage, sources, rows } = repoFiles;

  if (opts.mode === 'vendor-scan') {
    const results = await runVendorScan(path.resolve(opts.dir), { coverage, rows });
    return results.some((result) => !result.scanComplete) ? 1 : 0;
  }
  if (opts.mode === 'product-scan') {
    const result = await runProductScan(path.resolve(opts.dir), { coverage });
    return result.ok ? 0 : 1;
  }
  if (opts.mode === 'official-snippets') {
    return await fetchOfficialSnippets(path.resolve(opts.dir), { rows, sources });
  }

  // report / discover 都需要参考源 JSON
  const lit = await loadReferenceJson({ name: 'litellm', url: sources.sources.litellm.url, cacheDir: opts.cache ? path.resolve(opts.cache) : null, useCache: opts.useCache, maxCacheHours: opts.useCacheHours, localFile: opts.litellmFile });
  const md = await loadReferenceJson({ name: 'models-dev', url: sources.sources.modelsDev.url, cacheDir: opts.cache ? path.resolve(opts.cache) : null, useCache: opts.useCache, maxCacheHours: opts.useCacheHours, localFile: opts.modelsDevFile });

  if (opts.mode === 'discover') {
    const found = discoverModel(opts.discover, { litellm: lit.data, modelsDev: md.data, coverage });
    if (opts.json) { console.log(JSON.stringify(found, null, 2)); return 0; }
    if (!found.length) { console.log(`参考源未找到包含 "${opts.discover}" 的候选键`); return 0; }
    console.log(`模型 "${opts.discover}" 的参考源候选（共 ${found.length} 条，仅列前 40，第一方排前）：`);
    for (const f of found.slice(0, 40)) {
      console.log(`  ${f.label} ${f.source}:${f.key}  in=${f.input} out=${f.output} cr=${f.cacheRead} cw=${f.cacheWrite}${f.lastUpdated ? '  last_updated=' + f.lastUpdated + (f.lastUpdatedEqualsRelease ? '(=发布日!)' : '') : ''}${f.hasTiers ? '  [含tiers多档]' : ''}  src=${f.sourceUrl || '-'}  说明=${f.reason}`);
    }
    console.log('提醒：参考源只用来发现候选与历史证据，写入 CSV 前必须打开官方定价页核对当前牌价、档位与核查日期。');
    return 0;
  }

  const analysis = await analyzeReferences({
    rows, coverage, sources, litellm: lit.data, modelsDev: md.data, asOf: opts.asOf,
    refsMeta: { litellm: lit.meta, modelsDev: md.meta },
  });

  // 同时跑一次完整发布校验（结构 + 证据 + 覆盖），让 --check 不遗漏任何发布阻断问题
  const val = validateCard({ csvText: repoFiles.csvText, coverage, asOf: opts.asOf });
  const checkFailed = !val.ok || analysis.summary.historicalSourceMissing > 0;

  if (opts.json) {
    console.log(JSON.stringify({ checkFailed, publishValidationOk: val.ok, publishErrorCount: val.errors.length, publishErrors: val.errors, ...analysis }, null, 2));
  } else {
    console.log(renderMarkdownReport(analysis, { all: opts.all }));
    console.log('## 发布格式与证据校验（validate.mjs 同源）', '');
    if (val.ok) console.log('通过：当前 CSV 与覆盖配置满足发布校验（含行级 checked_at 与 vendorChecks 30 天有效期、别名、长上下文、双解析回读）。');
    else {
      console.log(`未通过（${val.errors.length} 个问题）——发布前必须全部修复：`);
      for (const e of val.errors.slice(0, 50)) console.log(`  - [${[e.scope, e.priceId, e.column].filter(Boolean).join(' | ')}] ${e.message}`);
    }
    console.log(`\n参考源快照说明：LiteLLM=${JSON.stringify(lit.meta)}；models.dev=${JSON.stringify(md.meta)}`);
  }

  if (opts.check) {
    if (checkFailed) console.error(`\n--check 未通过：publishValidationOk=${val.ok}，historicalSourceMissing=${analysis.summary.historicalSourceMissing}（退出码 1）。`);
    else console.error(`\n--check 通过（退出码 0）。注意：参考源差异提示共 ${analysis.summary.referenceDisagreeRows} 条，按规则不直接驱动改价，请人工审阅。`);
  }
  return opts.check && checkFailed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code)).catch((e) => { console.error(e.stack || e.message); process.exit(1); });
}
