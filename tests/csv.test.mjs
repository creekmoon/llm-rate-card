import test from 'node:test';
import assert from 'node:assert/strict';
import { HEADER, parseCsvStrict, parseCsvIndependent, serializeCsvObjects } from '../scripts/lib/csv.mjs';
import { normalizeCsvText } from '../scripts/format-csv.mjs';

const EXPECTED_HEADER = 'format_version,card_revision,price_id,vendor,product,region,model,tier,lifecycle,display_name,aliases,input_mode,input_usd_per_million,output_mode,output_usd_per_million,cache_read_mode,cache_read_usd_per_million,cache_write_mode,cache_write_usd_per_million,long_context_above,long_context_target_price_id,source_url,source_kind,source_page_role,checked_at,valid_from,valid_to,note';

function baseObj(overrides = {}) {
  const o = {};
  for (const k of HEADER) o[k] = '';
  return {
    format_version: '1', card_revision: '2026-12-28.1', price_id: 'cursor/openai/global/gpt-5.6-sol/standard',
    vendor: 'openai', product: 'cursor', region: 'global', model: 'gpt-5.6-sol', tier: 'standard', lifecycle: 'current',
    display_name: 'GPT-5.6 Sol', aliases: 'GPT-5.6 Sol|gpt-5.6-sol',
    input_mode: 'fixed', input_usd_per_million: '5', output_mode: 'fixed', output_usd_per_million: '30',
    cache_read_mode: 'fixed', cache_read_usd_per_million: '0.5', cache_write_mode: 'fixed', cache_write_usd_per_million: '6.25',
    source_url: 'https://example.com/pricing', source_kind: 'official', source_page_role: 'summary', checked_at: '2026-12-28',
    note: '测试备注',
    ...overrides,
  };
}

test('固定表头恰好 28 列且与 TRD 冻结字节完全一致', () => {
  assert.equal(HEADER.length, 28);
  assert.equal(HEADER.join(','), EXPECTED_HEADER);
});

test('含中文、逗号、双引号、竖线的字段序列化后双解析器均精确还原', () => {
  const a = baseObj({ display_name: '模型 "A", 测试', note: '包含, 逗号和 "引号" 与中文；alias 用|分隔', aliases: 'GPT-5.6 Sol|gpt-5.6-sol' });
  const b = baseObj({ price_id: 'openai-api/openai/global/gpt-5.4-pro/standard', vendor: 'openai', product: 'openai-api', model: 'gpt-5.4-pro', aliases: '', cache_read_mode: 'unpriced', cache_read_usd_per_million: '', cache_write_mode: 'same_as_input', cache_write_usd_per_million: '', note: '' });
  const text = serializeCsvObjects([a, b]);
  assert.equal(text.startsWith('﻿'), false);
  assert.equal((text.match(/(?<!\r)\n/g) || []).length, 0);
  assert.ok(text.endsWith('\r\n'));

  const s = parseCsvStrict(text).records;
  const i = parseCsvIndependent(text);
  assert.deepEqual(s, i);
  assert.equal(s.length, 3);
  assert.equal(s[1][9], '模型 "A", 测试');
  assert.equal(s[2][17], 'same_as_input');
  assert.equal(s[2][18], '');
});

test('拒绝 BOM、孤立 LF、孤立 CR、字段内换行、非引号字段裸引号、闭合引号后杂字符、缺末尾 CRLF', () => {
  const valid = serializeCsvObjects([baseObj()]);
  assert.throws(() => parseCsvStrict('﻿' + valid), /BOM/);
  assert.throws(() => parseCsvStrict(valid.replace(/\r\n/g, '\n')), /孤立 LF|行尾/);
  assert.throws(() => parseCsvStrict(valid.replace(/\r\n/g, '\r')), /CR/);
  assert.throws(() => parseCsvStrict('a,b,"x\ny"\r\n'), /换行/);
  assert.throws(() => parseCsvStrict('a,b"c\r\n'), /双引号/);
  assert.throws(() => parseCsvStrict('"abc"x,d\r\n'), /非法字符/);
  assert.throws(() => parseCsvStrict(valid.slice(0, -2)), /CRLF/);
  assert.throws(() => parseCsvStrict('"abc,d\r\n'), /未闭合|换行/);

  // 独立解析器同样拒绝上述坏样本
  assert.throws(() => parseCsvIndependent('﻿' + valid), /BOM/);
  assert.throws(() => parseCsvIndependent(valid.replace(/\r\n/g, '\n')), /孤立 LF|换行/);
  assert.throws(() => parseCsvIndependent('a,b"c\r\n'), /引号/);
  assert.throws(() => parseCsvIndependent('a,b,'), /CRLF/);
});

test('空行产生 1 字段记录，两个解析器行为一致（交给字段数校验拦截）', () => {
  const text = 'a,b\r\n\r\nc,d\r\n';
  const s = parseCsvStrict(text).records;
  const i = parseCsvIndependent(text);
  assert.deepEqual(s, i);
  assert.deepEqual(s[1], ['']);
});

test('normalizeCsvText 只重排行序与 aliases 排序，不改价格数字', () => {
  const a = baseObj({ price_id: 'zeta/p/global/m/standard', aliases: 'z|a|b', input_usd_per_million: '2.50' });
  const b = baseObj({ price_id: 'alpha/p/global/m/standard', model: 'm', aliases: 'c|a' });
  const messy = serializeCsvObjects([a, b]);
  const norm = normalizeCsvText(messy);
  const objs = parseCsvStrict(norm).records.slice(1);
  assert.equal(objs[0][2], 'alpha/p/global/m/standard');
  assert.equal(objs[0][10], 'a|c');
  assert.equal(objs[1][10], 'a|b|z');
  assert.equal(objs[1][12], '2.50');
  assert.equal(normalizeCsvText(norm), norm);
});
