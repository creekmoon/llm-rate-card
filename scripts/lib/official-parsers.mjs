/**
 * 官方定价页与官方弃用页解析器（纯函数，零外部依赖）。
 * 输入为今天实际抓取的 Markdown 或 HTML 文本，输出结构化价格行。
 * 注意：解析结果只是候选事实，维护者/Agent 必须核对原文与档位后才能写入 price-card.csv。
 */

export function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&');
}

export function stripMarkdownLinks(s) {
  return String(s ?? '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<a\s+[^>]*>.*?<\/a>/gi, ' ');
}

const HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g;

export function cleanHtmlText(s) {
  const noComments = String(s ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const unlinked = decodeEntities(stripMarkdownLinks(noComments).replace(HTML_TAG_RE, ' '));
  return unlinked.replace(/\s+/g, ' ').trim();
}

export function cleanMarkdownText(s) {
  const noComments = String(s ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const unlinked = stripMarkdownLinks(noComments).replace(HTML_TAG_RE, ' ').replace(/\\([$<>])/g, '$1');
  return decodeEntities(unlinked).replace(/\*\*/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
}

/** 从 HTML 或内嵌 HTML 表格的 Markdown 中抽取全部 <table>，返回二维字符串数组。 */
export function parseHtmlTables(markup) {
  const s = String(markup ?? '');
  return [...s.matchAll(/<table[\s\S]*?<\/table>/gi)].map((t) =>
    [...t[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((r) =>
      [...r[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => cleanHtmlText(c[1]))
    )
  ).filter((rows) => rows.length > 0);
}

/** 从 Markdown 中抽取管道表，兼容块引用前缀 `> ` 与转义 `\$`。 */
export function parsePipeTables(markdown) {
  const rawLines = String(markdown ?? '').split(/\r?\n/);
  const lines = rawLines.map((l) => l.replace(/^\s*(?:>\s*)+/, '').trim());
  const tables = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].startsWith('|')) {
      const block = [];
      let start = i;
      while (i < lines.length && lines[i].startsWith('|')) {
        block.push(lines[i]);
        i++;
      }
      if (block.length >= 2 && /^\|[\s:|-]+\|$/.test(block[1].replace(/\s+/g, '')) || (block.length >= 2 && block[1].includes('---'))) {
        const splitRow = (line) => line.slice(1, line.endsWith('|') ? -1 : undefined).split('|').map((c) => cleanMarkdownText(c));
        const headers = splitRow(block[0]);
        const rows = block.slice(2).map(splitRow);
        tables.push({ line: start + 1, headers, rows });
      }
      continue;
    }
    i++;
  }
  return tables;
}

/** 从字符串中提取 `$1.25`、`$1.25/M` 等美元金额；找不到返回 null。`-` 与 `Free` 由调用方区分。 */
export function firstDollar(text) {
  const s = String(text ?? '').replace(/~~[^~]*~~/g, '');
  const m = s.match(/\$\s*([0-9]+(?:\.[0-9]+)?)/);
  return m ? Number(m[1]) : null;
}

export function slugifyModelName(displayName) {
  return String(displayName)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** 将数值四舍五入到最多 8 位小数并去掉浮点误差（仅用于官方明示倍率乘法）。 */
export function roundRate(n) {
  return Number(Number(n).toFixed(8));
}

// ───────────────────────────── OpenAI ─────────────────────────────

function parseOpenAIRowCells(headers, cells) {
  const norm = headers.map((h) => h.toLowerCase());
  const get = (name) => {
    const idx = norm.indexOf(name);
    return idx >= 0 ? cells[idx] : undefined;
  };
  const rawModel = cleanMarkdownText(cells[0] ?? '');
  const model = rawModel.replace(/\s*\(<272K context length\)\s*/i, '').trim();
  if (norm.includes('short context input')) {
    const hasLong = cells.slice(5).some((v) => v && v !== '-' && firstDollar(v) !== null);
    return {
      rawModel,
      model,
      input: firstDollar(get('short context input')),
      output: firstDollar(get('short context output')),
      cacheRead: firstDollar(get('short context cached input')),
      cacheWrite: firstDollar(get('short context 30m write')),
      long: hasLong
        ? {
            input: firstDollar(get('long context input')),
            output: firstDollar(get('long context output')),
            cacheRead: firstDollar(get('long context cached input')),
            cacheWrite: firstDollar(get('long context 30m write')),
          }
        : null,
    };
  }
  if (norm[0] === 'category') {
    const modelName = cleanMarkdownText(cells[1] ?? '').replace(/\s*\((?:short|long) context\)\s*/i, '').trim();
    return {
      category: cleanMarkdownText(cells[0]),
      rawModel: modelName,
      model: modelName,
      input: firstDollar(get('input')),
      output: firstDollar(get('output')),
      cacheRead: firstDollar(get('cached input')),
      cacheWrite: firstDollar(get('30m write')),
      long: null,
    };
  }
  return {
    rawModel,
    model,
    input: firstDollar(get('input')),
    output: firstDollar(get('output')),
    cacheRead: firstDollar(get('cached input')),
    cacheWrite: null,
    long: null,
  };
}

export function parseOpenAIPricing(md) {
  const s = String(md ?? '');
  const sliceBetween = (startMarker, endMarkers) => {
    const start = s.indexOf(startMarker);
    if (start < 0) return '';
    let end = s.length;
    for (const em of endMarkers) {
      const idx = s.indexOf(em, start + startMarker.length);
      if (idx >= 0 && idx < end) end = idx;
    }
    return s.slice(start, end);
  };

  const parseSection = (body) => {
    const out = [];
    for (const t of parsePipeTables(body)) {
      for (const r of t.rows) {
        const parsed = parseOpenAIRowCells(t.headers, r);
        if (parsed.model && /^[a-z0-9]/i.test(parsed.model)) out.push(parsed);
      }
    }
    return out;
  };

  const standard = parseSection(sliceBetween('### Standard pricing data', ['### Fast pricing data']));
  const fast = parseSection(sliceBetween('### Fast pricing data', ['### Ultrafast pricing data']));
  const ultrafast = parseSection(sliceBetween('### Ultrafast pricing data', ['### Batch pricing data']));

  // Grouped tables 中含 Category 列的 Codex 行：第一张为标准档，随后含 Codex 的 Fast 表为 Fast 档
  const grouped = [];
  const tables = parsePipeTables(s);
  let seenStandardGrouped = false;
  for (const t of tables) {
    if (t.headers[0] !== 'Category') continue;
    if (!seenStandardGrouped) {
      for (const r of t.rows) {
        if (t.headers[1] === 'Model' && r[0] === 'Codex') {
          grouped.push({ tierKind: 'standard', ...parseOpenAIRowCells(t.headers, r) });
        }
      }
      seenStandardGrouped = true;
    } else {
      for (const r of t.rows) {
        if (t.headers.length <= 5 && t.headers[1] === 'Model' && r[0] === 'Codex') {
          grouped.push({ tierKind: 'fast', ...parseOpenAIRowCells(t.headers, r) });
        }
      }
      break;
    }
  }

  return { standard, fast, ultrafast, grouped };
}

export function parseOpenAIDeprecations(md) {
  const s = String(md ?? '');
  const upcomingStart = s.indexOf('## Upcoming deprecations');
  const pastStart = s.indexOf('## Past deprecations');
  const result = new Map();
  const parseRows = (body, section, defaultStatus) => {
    for (const t of parsePipeTables(body)) {
      if (!t.headers.some((h) => /model/i.test(h)) || !t.headers.some((h) => /shutdown/i.test(h))) continue;
      for (const r of t.rows) {
        const joined = r.join(' | ');
        const ids = [...joined.matchAll(/`([a-zA-Z0-9.\-]+)`/g)].map((m) => m[1]).filter((id) => /^(?:gpt|chatgpt|o\d|codex)/i.test(id));
        const statusCell = r.find((c) => /^(Active|Deprecated|Retired|Shutdown)$/i.test(c));
        const status = statusCell || defaultStatus;
        const dateRaw = cleanMarkdownText(r[0]).replace(/\*\*/g, '');
        const iso = parseEnglishDate(dateRaw);
        for (const id of new Set(ids)) {
          if (!result.has(id)) {
            result.set(id, { id, section, status, shutdownDate: iso, rowText: r.map(cleanMarkdownText).join(' | ') });
          }
        }
      }
    }
  };
  if (upcomingStart >= 0) {
    const end = s.indexOf('\n## ', upcomingStart + 5);
    parseRows(s.slice(upcomingStart, end > 0 ? end : undefined), 'upcoming', 'Deprecated');
  }
  if (pastStart >= 0) {
    const end = s.indexOf('### Historical notes', pastStart);
    parseRows(s.slice(pastStart, end > 0 ? end : undefined), 'past', 'Shutdown');
  }
  return result;
}

const MONTHS = { jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12 };

export function parseEnglishDate(text) {
  const m = String(text ?? '').match(/([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
  if (!m) return null;
  const mon = MONTHS[m[1].toLowerCase()];
  if (!mon) return null;
  return `${m[3]}-${String(mon).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}`;
}

// ───────────────────────────── Anthropic ─────────────────────────────

function parseAnthropicPriceCell(cell) {
  return firstDollar(cell);
}

export function parseAnthropicPricing(md) {
  const s = String(md ?? '');
  const tables = parsePipeTables(s);
  const base = [];
  for (const t of tables) {
    const h = t.headers.map((x) => x.toLowerCase());
    if (h[0] === 'model' && h.some((x) => x.includes('base input')) && h.some((x) => x.includes('5m cache'))) {
      for (const r of t.rows) {
        const fullLabel = cleanMarkdownText(r[0]);
        let contextKind = 'base';
        let contextNote = '';
        if (/for prompts over 100,000 tokens/i.test(fullLabel)) {
          contextKind = 'long';
          contextNote = 'prompts over 100,000 tokens';
        } else if (/for prompts up to 100,000 tokens/i.test(fullLabel)) {
          contextNote = 'prompts up to 100,000 tokens';
        }
        const nameMatch = fullLabel.match(/^(Claude\s+[A-Za-z]+\s+[0-9]+(?:\.[0-9]+)*)/i);
        const plainLabel = nameMatch ? nameMatch[1] : fullLabel.replace(/\s*\(.*$/, '').trim();
        const rPos = fullLabel.toLowerCase().indexOf('(retired');
        const retiredNote = rPos >= 0 ? fullLabel.slice(rPos + 1, fullLabel.lastIndexOf(')')).trim() : '';
        const model = slugifyModelName(plainLabel);
        base.push({
          rawLabel: fullLabel,
          label: plainLabel,
          model,
          contextKind,
          contextNote,
          retiredNote,
          input: parseAnthropicPriceCell(r[1]),
          cacheWrite5m: parseAnthropicPriceCell(r[2]),
          cacheWrite1h: parseAnthropicPriceCell(r[3]),
          cacheRead: parseAnthropicPriceCell(r[4]),
          output: parseAnthropicPriceCell(r[5]),
        });
      }
    }
  }

  // Fast mode table（位于 ### Fast mode pricing 标题之后）
  const fastIdx = s.indexOf('### Fast mode pricing');
  const fast = [];
  let fastSectionText = '';
  if (fastIdx >= 0) {
    const end = s.indexOf('\n### ', fastIdx + 10);
    fastSectionText = s.slice(fastIdx, end > 0 ? end : undefined);
    for (const t of parsePipeTables(fastSectionText)) {
      if (t.headers[0] === 'Model') {
        for (const r of t.rows) {
          const label = cleanMarkdownText(r[0]);
          fast.push({ label, model: slugifyModelName(label), input: firstDollar(r[1]), output: firstDollar(r[2]) });
        }
      }
    }
  }

  // Prompt caching multipliers（官方正文明示的倍率）
  let write5mMult = null;
  let write1hMult = null;
  const cacheMultSection = s.slice(Math.max(0, s.indexOf('### Prompt caching')), s.indexOf('### Data residency'));
  const multTable = parsePipeTables(cacheMultSection)[0];
  if (multTable) {
    for (const r of multTable.rows) {
      if (/5-minute cache write/i.test(r[0])) write5mMult = Number((r[1].match(/([0-9.]+)x/) || [])[1]);
      if (/1-hour cache write/i.test(r[0])) write1hMult = Number((r[1].match(/([0-9.]+)x/) || [])[1]);
    }
  }

  // 每个模型的 cache read 倍率表
  const hitMultByModel = {};
  const hitTables = parsePipeTables(cacheMultSection).slice(1);
  for (const t of hitTables) {
    if (!t.headers.some((h) => /cache hit multiplier/i.test(h))) continue;
    for (const r of t.rows) {
      const mult = Number((r[1].match(/([0-9.]+)x/) || [])[1]);
      const names = cleanMarkdownText(r[0]).split(/\s+and\s+|\s*,\s*/i).map((x) => x.replace(/^Claude\s+/i, 'Claude ').trim()).filter((n) => n && !/^all other models$/i.test(n));
      for (const n of names) hitMultByModel[slugifyModelName(n)] = mult;
    }
  }

  const defaultHitRow = hitTables.flatMap((t) => t.rows).find((r) => /all other models/i.test(r[0]));
  const defaultHitMultiplier = defaultHitRow ? Number((defaultHitRow[1].match(/([0-9.]+)x/) || [])[1]) : null;
  return { base, fast, fastSectionText: cleanMarkdownText(fastSectionText), multipliers: { write5m: write5mMult, write1h: write1hMult, hitDefault: defaultHitMultiplier, hitByModel: hitMultByModel } };
}

export function parseAnthropicDeprecations(md) {
  const result = new Map();
  for (const t of parsePipeTables(md)) {
    if (t.headers[0] === 'API model name') {
      for (const r of t.rows) {
        const id = cleanMarkdownText(r[0]);
        const parseDate = (cell) => {
          const c = cleanMarkdownText(cell);
          if (!c || /^N\/A$/i.test(c) || /to be announced/i.test(c) || /not sooner/i.test(c)) return null;
          return parseEnglishDate(c);
        };
        result.set(id, {
          id,
          state: cleanMarkdownText(r[1]),
          deprecatedOn: parseDate(r[2]),
          retirementDate: parseDate(r[3]),
          retirementText: cleanMarkdownText(r[3]),
        });
      }
    } else if (t.headers[0] === 'Retirement date') {
      for (const r of t.rows) {
        const ids = [...r[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        const replacements = [...r[2].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
        for (const id of ids) {
          const cur = result.get(id) || { id };
          cur.retirementDate = parseEnglishDate(r[0]) || cur.retirementDate;
          cur.replacements = replacements;
          result.set(id, cur);
        }
      }
    }
  }
  return result;
}

// ───────────────────────────── Google ─────────────────────────────

export function parseGooglePricing(text) {
  const s = String(text ?? '');
  const byModel = new Map();
  // 按 `## 标题 {#anchor}` 切段
  const headingRe = /^##\s+(.+?)(?:\s*\{#([^}]+)\})?\s*$/gm;
  const headings = [];
  let m;
  while ((m = headingRe.exec(s)) !== null) headings.push({ title: m[1].trim(), anchor: m[2] || '', index: m.index, end: headingRe.lastIndex });
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    const body = s.slice(h.end, i + 1 < headings.length ? headings[i + 1].index : s.length);
    // 找 Standard 标签紧跟的 <table>
    const tables = [];
    const tableMatches = [...body.matchAll(/<table[\s\S]*?<\/table>/gi)];
    for (const tm of tableMatches) {
      const before = body.slice(Math.max(0, tm.index - 120), tm.index).trimEnd();
      const label = before.split(/\n\s*\n/).pop().trim();
      tables.push({ label, html: tm[0] });
    }
    const stdTable = tables.find((t) => /^Standard$/i.test(t.label));
    if (!stdTable) continue;
    const parsedTables = parseHtmlTables(stdTable.html);
    if (!parsedTables.length) continue;
    const rows = parsedTables[0];
    if (!rows[0] || !rows[0].some((c) => /Paid Tier/i.test(c))) continue;
    const paidIdx = rows[0].findIndex((c) => /Paid Tier/i.test(c));
    const getFeature = (re) => {
      const r = rows.slice(1).find((row) => re.test(row[0]));
      return r ? r[paidIdx] : '';
    };
    const inputCell = getFeature(/^Input price/i);
    const outputCell = getFeature(/^Output price/i);
    const cacheCell = getFeature(/^Context cach/i);
    // 官方规范 model id：段落里 *[`gemini-...`] 或反引号 `gemini-...`，退回 anchor
    const codeMatch = body.match(/\*\[`([a-z0-9.\-]+)`\]/i) || body.match(/`((?:gemini|learnlm)-[a-z0-9.\-]+)`/i);
    const model = (codeMatch ? codeMatch[1] : h.anchor).toLowerCase();
    const longInfo = parseGoogleLongSegments(inputCell, outputCell, cacheCell);
    byModel.set(model, {
      model,
      heading: h.title,
      input: firstDollar(inputCell),
      output: firstDollar(outputCell),
      cacheRead: /not available/i.test(cacheCell) ? null : firstDollar(cacheCell),
      long: longInfo,
      inputCell,
      outputCell,
      cacheCell,
    });
  }
  return byModel;
}

/** 解析 Google 形如 "$2.00, prompts <= 200k tokens $4.00, prompts > 200k tokens" 的分档单元格。 */
function parseGoogleLongSegments(inputCell, outputCell, cacheCell) {
  if (!/[<>≤≥]/.test(inputCell) || !/[<>≤≥]/.test(outputCell || '')) return null;
  const extract = (cell) => {
    if (!cell) return null;
    const segs = [...cell.matchAll(/\$\s*([0-9.]+)[^$]*?(<=|≤|<|>=|>|≥)\s*(\d+(?:\.\d+)?)\s*k(?:\s*tokens?)?/gi)];
    if (segs.length < 2) return null;
    const baseSeg = segs.find((s) => /<=|≤|</.test(s[2]));
    const longSeg = segs.find((s) => />|≥/.test(s[2]));
    if (!baseSeg || !longSeg) return null;
    const thresholdTokens = Math.round(Number(longSeg[3]) * 1000);
    return { value: Number(baseSeg[1]), longValue: Number(longSeg[1]), thresholdTokens, baseOp: baseSeg[2], longOp: longSeg[2] };
  };
  const i = extract(inputCell);
  const o = extract(outputCell);
  const c = cacheCell ? extract(cacheCell) : null;
  if (!i || !o) return null;
  // longAbove（严格大于）：官方 base 为 <= N 时 longAbove=N；base 为 < N 时 longAbove=N-1
  const longAbove = /<=|≤/.test(i.baseOp) ? i.thresholdTokens : i.thresholdTokens - 1;
  return {
    longAbove,
    input: i.longValue,
    output: o.longValue,
    cacheRead: c ? c.longValue : null,
  };
}

export function parseGoogleDeprecations(rawHtml) {
  const decoded = String(rawHtml ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
  const result = new Map();
  const sections = decoded.split(/\\?\n(?=#{1,3}\s)/);
  for (const sec of sections) {
    const titleMatch = sec.match(/^#{2,3}\s+(.+)/);
    const sectionTitle = titleMatch ? titleMatch[1].replace(/\{#[^}]+\}/g, '').trim() : '';
    const tables = parseHtmlTables(sec);
    for (const rows of tables) {
      if (!rows[0] || !rows[0].some((h) => /Shutdown date/i.test(h))) continue;
      for (const r of rows.slice(1)) {
        const rawModel = (r[0].match(/`([^`]+)`/) || [null, r[0]])[1];
        if (!rawModel) continue;
        const shutdownRaw = r[2] || '';
        const shutdownDate = parseEnglishDate(shutdownRaw);
        const replacementText = r[3] || '';
        const prev = result.get(rawModel);
        if (!prev) {
          result.set(rawModel, { id: rawModel, sectionTitle, releaseDate: parseEnglishDate(r[1] || ''), shutdownText: shutdownRaw, shutdownDate, replacementText, routesTo: extractRouteTarget(replacementText) });
        }
      }
    }
  }
  return result;
}

function extractRouteTarget(text) {
  const m = text.match(/`([^`]+)`/);
  return m ? m[1] : null;
}

// ───────────────────────────── DeepSeek ─────────────────────────────

export function parseDeepSeekPricing(md) {
  const tables = parsePipeTables(md);
  const t = tables.find((tb) => tb.rows.some((r) => /PRICING/i.test(r[0]) && r.some((c) => /CACHE HIT/i.test(c))));
  if (!t) return {};
  const models = [];
  // 首行：前几列是标签，后面列是模型名（可能带 (1) 脚注）
  const modelCols = [];
  for (let c = 3; c < t.headers.length; c++) {
    const raw = (t.headers[c] || '').replace(/\(\d+\)$/, '').trim();
    if (raw && /^deepseek-/i.test(raw)) modelCols.push({ col: c, model: raw.toLowerCase(), rawHeader: t.headers[c] });
  }
  for (const mc of modelCols) {
    const rec = { model: mc.model, peak: { input: null, output: null, cacheRead: null }, offPeak: { input: null, output: null, cacheRead: null }, modelVersion: '' };
    for (const r of t.rows) {
      if (/^MODEL VERSION$/i.test(r[0])) rec.modelVersion = cleanMarkdownText(r[mc.col]);
      if (!/PRICING/i.test(r[0])) continue;
      const metric = cleanMarkdownText(r[1]).toUpperCase();
      const period = cleanMarkdownText(r[2]).toUpperCase();
      const val = firstDollar(r[mc.col]);
      const bucket = period.includes('OFF-PEAK') ? rec.offPeak : period === 'PEAK' ? rec.peak : null;
      if (!bucket) continue;
      if (metric.includes('CACHE HIT')) bucket.cacheRead = val;
      else if (metric.includes('CACHE MISS')) bucket.input = val;
      else if (metric.includes('OUTPUT')) bucket.output = val;
    }
    models.push(rec);
  }
  // 官方脚注中的仍可用旧名别名
  const aliasMention = String(md).match(/\(\d+\)\s+Use `deepseek-flash`[^\n]+/);
  const legacyAliases = aliasMention ? [...aliasMention[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((x) => x !== 'deepseek-flash') : [];
  return { models, legacyAliases };
}

// ───────────────────────────── Kimi（MDX DocTable） ─────────────────────────────

function extractBalancedJs(s, start) {
  const open = s[start];
  const close = open === '[' ? ']' : open === '{' ? '}' : null;
  if (!close) throw new Error('extractBalancedJs 起始字符不是 [ 或 {');
  let depth = 0;
  let inStr = null;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '`' || ch === "'" || ch === '"') { inStr = ch; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return { text: s.slice(start, i + 1), end: i + 1 };
    }
  }
  throw new Error('extractBalancedJs 未找到闭合括号');
}

function splitTopLevelComma(text) {
  const out = [];
  let depth = 0;
  let inStr = null;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\') { cur += text[i + 1] ?? ''; i++; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '`' || ch === "'" || ch === '"') { inStr = ch; cur += ch; continue; }
    if (ch === '[' || ch === '{' || ch === '(') depth++;
    if (ch === ']' || ch === '}' || ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function lastBacktickLabel(expr) {
  const children = expr.match(/children\s*:\s*`([^`]*)`/);
  if (children) return children[1];
  const title = expr.match(/title\s*:\s*`([^`]*)`/);
  if (title) return title[1];
  const first = expr.match(/`([^`]*)`/);
  return first ? first[1] : cleanMarkdownText(expr);
}

/** 从 Kimi HTML 中提取编译后的 MDX DocTable({ columns: [...], rows: [...] })。 */
export function parseKimiDocTables(html) {
  const s = String(html ?? '');
  const out = [];
  const markerRe = /name:\s*`DocTable`\s*,\s*children:\s*_jsx\(\s*DocTable\s*,\s*\{/g;
  let m;
  while ((m = markerRe.exec(s)) !== null) {
    const objStart = s.indexOf('{', m.index + m[0].length - 1);
    // 直接找 columns:[ 与 rows:[ 的更稳妥方式：在块内分别提取平衡数组
    void objStart;
    const colIdx = s.indexOf('columns:[', m.index);
    const rowIdx = s.indexOf('rows:[', m.index);
    if (colIdx < 0 || rowIdx < 0) continue;
    const colsArr = extractBalancedJs(s, colIdx + 'columns:'.length).text;
    const rowsArr = extractBalancedJs(s, rowIdx + 'rows:'.length).text;
    const colItems = splitTopLevelComma(colsArr.slice(1, -1));
    const headers = colItems.map((c) => lastBacktickLabel(c));
    const rowItems = splitTopLevelComma(rowsArr.slice(1, -1));
    const rows = rowItems.map((rExpr) => {
      const inner = rExpr.trim().startsWith('[') ? rExpr.trim().slice(1, -1) : rExpr;
      return splitTopLevelComma(inner).map((cell) => lastBacktickLabel(cell));
    });
    out.push({ headers, rows });
    markerRe.lastIndex = rowIdx + rowsArr.length;
  }
  return out;
}

export function parseKimiPricing(html) {
  const tables = parseKimiDocTables(html);
  const models = new Map();
  for (const t of tables) {
    const h = t.headers.map((x) => x.toLowerCase());
    const inputIdx = h.indexOf('input');
    const outputIdx = h.indexOf('output');
    const crIdx = h.indexOf('cached input');
    const cw5Idx = h.findIndex((x) => x.includes('5m write'));
    const cw1Idx = h.findIndex((x) => x.includes('1h write'));
    if (inputIdx < 0 || outputIdx < 0 || crIdx < 0) continue;
    for (const r of t.rows) {
      const model = (r[0] || '').trim().toLowerCase();
      if (!/^kimi-/.test(model)) continue;
      models.set(model, {
        model,
        input: firstDollar(r[inputIdx]),
        output: firstDollar(r[outputIdx]),
        cacheRead: firstDollar(r[crIdx]),
        cacheWrite5m: cw5Idx >= 0 ? firstDollar(r[cw5Idx]) : null,
        cacheWrite1h: cw1Idx >= 0 ? firstDollar(r[cw1Idx]) : null,
        series: cw5Idx >= 0 ? 'K3' : 'K2',
      });
    }
  }
  return models;
}

// ───────────────────────────── MiniMax ─────────────────────────────

export function parseMiniMaxPricing(md) {
  const tables = parsePipeTables(md);
  const t = tables.find((tb) => tb.headers.some((h) => /Input.*tokens/i.test(h)) && tb.rows.some((r) => /MiniMax-M\d/i.test(r[0])));
  if (!t) return [];
  const out = [];
  for (const r of t.rows) {
    const rawModel = cleanMarkdownText(r[0]);
    const isPartner = /US Hosting|partners/i.test(rawModel);
    const model = rawModel.split(/\s+/)[0];
    const hasPromo = /~~/.test(r[1]) || /50% off/i.test(rawModel);
    out.push({
      rawModel,
      model,
      isPartnerHosting: isPartner,
      isThirdPartyHosted: /^DeepSeek/i.test(model),
      hasPromo,
      input: firstDollar(r[1]),
      output: firstDollar(r[2]),
      cacheRead: firstDollar(r[3]),
    });
  }
  return out;
}

// ───────────────────────────── xAI API ─────────────────────────────

export function parseXaiPricing(md) {
  const tables = parsePipeTables(md);
  const t = tables.find((tb) => tb.headers.some((h) => /Cached input/i.test(h)) && tb.rows.some((r) => /grok-/.test(r[0])));
  const models = new Map();
  if (!t) return models;
  for (const r of t.rows) {
    const raw = cleanMarkdownText(r[0]);
    const m = raw.match(/^(grok-[a-z0-9.\-]+)\s*\(\s*([<>≥≤=]+)\s*(\d+)k\s*prompt tokens\s*\)$/i);
    if (!m) continue;
    const model = m[1].toLowerCase();
    const op = m[2];
    const thresholdTokens = Number(m[3]) * 1000;
    const cur = models.get(model) || { model, contextWindow: cleanMarkdownText(r[1]), base: null, long: null, baseCondition: '', longCondition: '', thresholdTokens: null };
    const prices = { input: firstDollar(r[2]), cacheRead: firstDollar(r[3]), output: firstDollar(r[4]) };
    if (op === '<' || op === '≤') {
      cur.base = prices;
      cur.baseCondition = raw;
    } else {
      cur.long = prices;
      cur.longCondition = raw;
      cur.thresholdTokens = thresholdTokens;
      cur.longOperator = op;
    }
    models.set(model, cur);
  }
  return models;
}

// ───────────────────────────── Z.ai ─────────────────────────────

export function parseZaiPricing(md) {
  const out = new Map();
  for (const t of parsePipeTables(md)) {
    const h = t.headers.map((x) => x.toLowerCase());
    if (h[0] === 'model' && h.some((x) => x.includes('cached input')) && h.some((x) => x === 'output')) {
      const iIdx = h.indexOf('input');
      const crIdx = h.findIndex((x) => x.includes('cached input') && !x.includes('storage'));
      const storageIdx = h.findIndex((x) => x.includes('storage'));
      const oIdx = h.indexOf('output');
      for (const r of t.rows) {
        const rawModel = r[0].replace(/\*/g, '').trim();
        if (!/^GLM-/i.test(rawModel)) continue;
        const model = rawModel.toLowerCase();
        if (!out.has(model)) {
          out.set(model, {
            rawModel,
            model,
            input: firstDollar(r[iIdx]),
            cacheRead: firstDollar(r[crIdx]),
            output: firstDollar(r[oIdx]),
            storageLabel: storageIdx >= 0 ? r[storageIdx] : '',
          });
        }
      }
    }
  }
  return out;
}

// ───────────────────────────── Meta ─────────────────────────────

export function parseMetaPricing(md) {
  const lines = String(md ?? '').split(/\r?\n/);
  const out = new Map();
  let pendingIds = [];
  const flushTable = (headers, rows) => {
    if (!pendingIds.length) return;
    const h = headers.map((x) => x.toLowerCase());
    const rowLabels = rows.map((r) => (r[0] || '').toLowerCase());
    if (!rowLabels.some((x) => x.includes('input')) || !rowLabels.some((x) => x.includes('output'))) { pendingIds = []; return; }
    for (const id of pendingIds) {
      const cur = out.get(id) || { model: id };
      if (h.some((x) => x.includes('up to 200k')) || h.some((x) => x.includes('over 200k'))) {
        const baseCol = h.findIndex((x) => x.includes('up to 200k'));
        const longCol = h.findIndex((x) => x.includes('over 200k'));
        cur.base = cur.base || {};
        cur.long = cur.long || {};
        for (const r of rows) {
          const k = r[0].toLowerCase();
          if (k.includes('cached input')) { cur.base.cacheRead = firstDollar(r[baseCol]); cur.long.cacheRead = firstDollar(r[longCol]); }
          else if (k.trim().startsWith('input')) { cur.base.input = firstDollar(r[baseCol]); cur.long.input = firstDollar(r[longCol]); }
          else if (k.includes('output')) { cur.base.output = firstDollar(r[baseCol]); cur.long.output = firstDollar(r[longCol]); }
        }
      } else {
        const valCol = 1;
        cur.base = cur.base || {};
        for (const r of rows) {
          const k = r[0].toLowerCase();
          if (k.includes('cached input')) cur.base.cacheRead = firstDollar(r[valCol]);
          else if (k.trim().startsWith('input')) cur.base.input = firstDollar(r[valCol]);
          else if (k.includes('output')) cur.base.output = firstDollar(r[valCol]);
        }
      }
      out.set(id, cur);
    }
    pendingIds = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^###\s/.test(line)) pendingIds = [];
    if (!line.trim().startsWith('|')) {
      const ids = [...line.matchAll(/`(muse-[a-z0-9.\-]+)`/g)].map((m) => m[1]);
      if (ids.length && (/^Model[s]?:/.test(line.trim()) || /rates:|has two price tiers/.test(line))) {
        for (const id of ids) if (!pendingIds.includes(id)) pendingIds.push(id);
      }
      continue;
    }
    // 管道表块
    const block = [];
    while (i < lines.length && lines[i].trim().startsWith('|')) {
      block.push(lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => cleanMarkdownText(c)));
      i++;
    }
    i--;
    if (block.length >= 2) flushTable(block[0], block.slice(2));
  }
  return out;
}

// ───────────────────────────── Amazon Bedrock (Ergo) ─────────────────────────────

export function parseAmazonErgoModelCard(md) {
  const out = [];
  for (const t of parsePipeTables(md)) {
    const h = t.headers.map((x) => x.toLowerCase());
    if (h[0].includes('inference option') && h.some((x) => x.includes('cache write'))) {
      const oIdx = h.findIndex((x) => x.includes('output'));
      const crIdx = h.findIndex((x) => x.includes('cache read'));
      const cwIdx = h.findIndex((x) => x.includes('cache write'));
      const iIdx = h.indexOf('input');
      for (const r of t.rows) {
        const label = r[0];
        const region = /global cris/i.test(label) ? 'global' : /us cris/i.test(label) ? 'us' : null;
        if (!region) continue;
        out.push({
          region,
          option: label,
          input: firstDollar(r[iIdx]),
          output: firstDollar(r[oIdx]),
          cacheRead: firstDollar(r[crIdx]),
          cacheWrite: firstDollar(r[cwIdx]),
        });
      }
    }
  }
  const ids = { base: null, geo: null, global: null };
  for (const t of parsePipeTables(md)) {
    const h = t.headers.map((x) => x.toLowerCase());
    if (h[0].includes('endpoint') && h.some((x) => x.includes('model id'))) {
      const row = t.rows[0];
      if (row) {
        ids.base = (cleanMarkdownText(row[1]).match(/[a-z0-9.\-]+/) || [null])[0];
        ids.geo = (cleanMarkdownText(row[2]).match(/[a-z0-9.\-]+/) || [null])[0];
        ids.global = (cleanMarkdownText(row[3]).match(/[a-z0-9.\-]+/) || [null])[0];
      }
    }
  }
  return { tiers: out, ids };
}

// ───────────────────────────── Grok Build / Cursor 产品页 ─────────────────────────────

/** 从官方 llms.txt 提取模型专页；只接受指定专页前缀，去掉 .md 并按 slug 去重。 */
export function parseGrokBuildModelIndex(markdown) {
  const prefix = 'https://docs.grok.com/build/agents-window/models/';
  const bySlug = new Map();
  for (const match of String(markdown ?? '').matchAll(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g)) {
    const rawUrl = match[2];
    if (!rawUrl.startsWith(prefix)) continue;
    const slug = rawUrl.slice(prefix.length).replace(/\.md$/, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) continue;
    if (!bySlug.has(slug)) bySlug.set(slug, { slug, url: `${prefix}${slug}`, title: match[1].trim() });
  }
  return [...bySlug.values()];
}

/** 统一解析产品页价格单元格：`-` → same_as_input；free（不区分大小写）→ fixed 0 并保留 raw；数字 → fixed。 */
function productPriceCell(rawCell, stripUnit = false) {
  const t = String(rawCell ?? '').trim().replace(stripUnit ? /\/M.*$/i : /$^/, '').trim();
  if (t === '-') return { mode: 'same_as_input', value: null, raw: t };
  if (/^free$/i.test(t)) return { mode: 'fixed', value: 0, raw: t };
  const d = firstDollar(t) ?? Number(t);
  return { mode: 'fixed', value: Number.isFinite(d) ? d : null, raw: t };
}

export function parseGrokBuildSummary(md) {
  const items = [];
  let section = '';
  for (const line of String(md ?? '').split(/\r?\n/)) {
    if (/^#{2,3}\s/.test(line)) section = line.replace(/^#+\s*/, '').trim();
    const m = line.match(/^\*\s+(.+?)\s+\(([^)]+)\):\s+input\s+([^,]+),\s+cache write\s+([^,]+),\s+cache read\s+([^,]+),\s+output\s+(.+)$/i);
    if (!m) continue;
    items.push({
      name: m[1].trim(),
      providerLabel: m[2].trim(),
      section,
      input: productPriceCell(m[3], true),
      cacheWrite: productPriceCell(m[4], true),
      cacheRead: productPriceCell(m[5], true),
      output: productPriceCell(m[6], true),
    });
  }
  return items;
}

export function parseGrokBuildModelPage(html, slug) {
  const tables = parseHtmlTables(html);
  // 必须按表头筛价格表，跳过 Tools 表（Tools 表常排在第 0 个）
  const priceTable = tables.find((t) => t[0] && t[0].includes('Name') && t[0].includes('Input') && t[0].includes('Output') && t[0].includes('Cache read'));
  const plain = decodeEntities(String(html).replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
  const modelId = (plain.match(/Model ID\s+([a-zA-Z0-9._-]+)/) || [])[1] || null;
  const providerLabel = (plain.match(/Provider\s+([A-Za-z.]+)\s+Capabilities/) || [])[1] || null;
  const lastUpdatedRaw = (plain.match(/Last updated\s+([A-Za-z]+\s+\d{1,2},\s*\d{4})/) || [])[1] || '';
  const rows = priceTable ? priceTable.slice(1).map((r) => ({
    name: r[0],
    provider: r[1],
    input: productPriceCell(r[2]),
    cacheWrite: productPriceCell(r[3]),
    cacheRead: productPriceCell(r[4]),
    output: productPriceCell(r[5]),
  })) : [];

  // 抽取正文 Pricing 段落的纯文本（用于正文明确价格/倍率与显式 slug 核验）
  const pricingPos = plain.indexOf('Pricing ');
  const pricingText = pricingPos >= 0 ? plain.slice(pricingPos, pricingPos + 6000) : plain.slice(0, 6000);
  return { slug, modelId, providerLabel, lastUpdated: parseEnglishDate(lastUpdatedRaw), lastUpdatedText: lastUpdatedRaw, rows, hasPriceTable: Boolean(priceTable), pricingText, plainText: plain };
}
