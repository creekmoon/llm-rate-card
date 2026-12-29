/**
 * 严格 CSV 读写工具（零依赖，仅供仓库维护与发布校验使用，不作为公共运行时 SDK）。
 * 文件契约：UTF-8 无 BOM、逗号分隔、CRLF 行尾、首行固定表头、字段内禁止换行、文件末尾有 CRLF。
 */

export const HEADER = Object.freeze([
  'format_version', 'card_revision', 'price_id', 'vendor', 'product', 'region', 'model', 'tier', 'lifecycle', 'display_name', 'aliases',
  'input_mode', 'input_usd_per_million', 'output_mode', 'output_usd_per_million', 'cache_read_mode', 'cache_read_usd_per_million', 'cache_write_mode', 'cache_write_usd_per_million',
  'long_context_above', 'long_context_target_price_id', 'source_url', 'source_kind', 'source_page_role', 'checked_at', 'valid_from', 'valid_to', 'note',
]);

export function escapeCsvField(value) {
  const s = String(value ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** 把对象数组序列化为符合契约的 CSV 文本（固定表头、CRLF、末尾换行、不排序——排序由 format-csv 负责）。 */
export function serializeCsvObjects(objects, { includeHeader = true } = {}) {
  const lines = [];
  if (includeHeader) lines.push(HEADER.map(escapeCsvField).join(','));
  for (const obj of objects) {
    lines.push(HEADER.map((k) => escapeCsvField(obj[k])).join(','));
  }
  return lines.length ? lines.join('\r\n') + '\r\n' : '';
}

/**
 * 严格解析器 A：按字符索引推进的状态机。
 * 返回 { records: string[][], physicalLines: number[] }，任何违反契约的语法抛 Error（带行号）。
 */
export function parseCsvStrict(text) {
  if (typeof text !== 'string') throw new Error('CSV 输入必须是字符串');
  if (text.length === 0) throw new Error('CSV 文件为空');
  if (text.charCodeAt(0) === 0xfeff) throw new Error('CSV 文件不得带 UTF-8 BOM');

  const records = [];
  const physicalLines = [];
  const len = text.length;
  let i = 0;
  let lineNo = 1;

  while (i < len) {
    // 空行检查：行首直接是 CRLF 属于空行记录，交给字段数/空行校验报错，这里也显式标注
    const startLine = lineNo;
    const fields = [];

    while (true) {
      let field = '';
      if (i >= len) {
        throw new Error(`第 ${startLine} 行：记录意外在文件末尾中断（缺少末尾 CRLF）`);
      }
      if (text[i] === '"') {
        // 引号包裹字段
        i++;
        let closed = false;
        while (i < len) {
          const ch = text[i];
          if (ch === '"') {
            if (text[i + 1] === '"') {
              field += '"';
              i += 2;
              continue;
            }
            i++;
            closed = true;
            break;
          }
          if (ch === '\r' || ch === '\n') {
            throw new Error(`第 ${lineNo} 行：字段内不允许内嵌换行（CR/LF）`);
          }
          field += ch;
          i++;
        }
        if (!closed) throw new Error(`第 ${startLine} 行：引号字段未闭合`);
        // 闭合引号后只能是逗号或 CRLF（或文件末尾——由末尾换行检查报错）
        if (i < len && text[i] !== ',' && !(text[i] === '\r' && text[i + 1] === '\n')) {
          throw new Error(`第 ${lineNo} 行：闭合引号后出现非法字符 "${text[i]}"（第 ${i} 字符附近）`);
        }
      } else {
        // 非引号字段：不允许出现引号或孤立 CR/LF
        while (i < len) {
          const ch = text[i];
          if (ch === ',') break;
          if (ch === '\r') {
            if (text[i + 1] !== '\n') throw new Error(`第 ${lineNo} 行：发现孤立 CR（必须使用 CRLF）`);
            break;
          }
          if (ch === '\n') throw new Error(`第 ${lineNo} 行：发现孤立 LF（必须使用 CRLF）`);
          if (ch === '"') throw new Error(`第 ${lineNo} 行：非引号字段内不允许出现未转义双引号`);
          field += ch;
          i++;
        }
      }
      fields.push(field);

      if (i >= len) {
        // 未以 CRLF 结尾
        records.push(fields);
        physicalLines.push(startLine);
        throw new Error('CSV 文件末尾必须以 CRLF 换行结束');
      }
      if (text[i] === ',') {
        i++;
        continue;
      }
      // 此处必为 \r\n
      i += 2;
      lineNo++;
      records.push(fields);
      physicalLines.push(startLine);
      break;
    }
  }

  return { records, physicalLines };
}

/**
 * 独立解析器 B：基于逐 token 状态迁移（start / inUnquoted / inQuoted / afterQuote）的另一套实现，
 * 与 parseCsvStrict 不共享代码，用于交叉回读一致性验证。
 */
export function parseCsvIndependent(text) {
  if (typeof text !== 'string') throw new Error('CSV 输入必须是字符串');
  if (text.length === 0) throw new Error('CSV 文件为空');
  if (text.charCodeAt(0) === 0xfeff) throw new Error('独立解析：存在 BOM');
  const S_START = 0, S_UNQUOTED = 1, S_QUOTED = 2, S_QUOTE_IN_QUOTED = 3;
  let state = S_START;
  let current = '';
  let row = [];
  const rows = [];
  let line = 1;
  let dirty = false; // 自上一个 CRLF 以来是否消费过任何字符

  const finishRecord = () => {
    row.push(current);
    rows.push(row);
    row = [];
    current = '';
    state = S_START;
    dirty = false;
    line++;
  };

  for (let p = 0; p < text.length; p++) {
    const c = text[p];
    if (state !== S_QUOTED) dirty = true;
    switch (state) {
      case S_START:
        dirty = true;
        if (c === '"') { state = S_QUOTED; dirty = true; }
        else if (c === ',') { row.push(current); current = ''; }
        else if (c === '\r') {
          if (text[p + 1] !== '\n') throw new Error(`独立解析：第 ${line} 行孤立 CR`);
          p++;
          finishRecord();
        } else if (c === '\n') {
          throw new Error(`独立解析：第 ${line} 行孤立 LF`);
        } else {
          current += c;
          state = S_UNQUOTED;
        }
        break;
      case S_UNQUOTED:
        if (c === ',') { row.push(current); current = ''; state = S_START; }
        else if (c === '\r') {
          if (text[p + 1] !== '\n') throw new Error(`独立解析：第 ${line} 行孤立 CR`);
          p++;
          finishRecord();
        } else if (c === '\n' || c === '"') {
          throw new Error(`独立解析：第 ${line} 行未引用字段含换行或引号`);
        } else {
          current += c;
        }
        break;
      case S_QUOTED:
        if (c === '"') { state = S_QUOTE_IN_QUOTED; }
        else if (c === '\r' || c === '\n') { throw new Error(`独立解析：第 ${line} 行引号内出现换行`); }
        else { current += c; }
        break;
      case S_QUOTE_IN_QUOTED:
        if (c === '"') { current += '"'; state = S_QUOTED; }
        else if (c === ',') { row.push(current); current = ''; state = S_START; }
        else if (c === '\r' && text[p + 1] === '\n') { p++; finishRecord(); }
        else { throw new Error(`独立解析：第 ${line} 行引号闭合后字符非法`); }
        break;
      default:
        throw new Error('独立解析：未知状态');
    }
  }

  if (state === S_QUOTED || state === S_QUOTE_IN_QUOTED) {
    // S_QUOTE_IN_QUOTED 在 EOF 说明缺末尾 CRLF
    if (state === S_QUOTED) throw new Error('独立解析：引号未闭合');
    throw new Error('独立解析：文件未以 CRLF 结尾');
  }
  if (dirty) throw new Error('独立解析：文件未以 CRLF 结尾');
  return rows;
}

export function recordsToObjects(records) {
  return records.map((r) => {
    const obj = {};
    HEADER.forEach((k, idx) => { obj[k] = r[idx] ?? ''; });
    return obj;
  });
}

export function objectsEqualByFields(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Array.isArray(a[i]) !== Array.isArray(b[i])) return false;
    if (Array.isArray(a[i]) && a[i].length !== b[i].length) return false;
    for (let j = 0; j < HEADER.length; j++) {
      const va = Array.isArray(a[i]) ? a[i][j] : a[i]?.[HEADER[j]];
      const vb = Array.isArray(b[i]) ? b[i][j] : b[i]?.[HEADER[j]];
      if (va !== vb) return false;
    }
  }
  return true;
}
