#!/usr/bin/env node
/**
 * 发布校验入口（只读，不修改 CSV）：
 *   node scripts/validate.mjs
 *   node scripts/validate.mjs --csv path/to/price-card.csv --as-of 2026-12-28 --json
 *
 * 退出码：0 = 全部通过；1 = 存在校验错误或参数错误。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCard, utcTodayIso } from './lib/validate-core.mjs';
import { HEADER } from './lib/csv.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

export function parseArgs(argv) {
  const opts = { csv: path.join(REPO, 'price-card.csv'), coverage: path.join(REPO, 'config', 'coverage.json'), asOf: utcTodayIso(), json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--csv') { opts.csv = path.resolve(argv[++i] ?? ''); }
    else if (a === '--coverage') { opts.coverage = path.resolve(argv[++i] ?? ''); }
    else if (a === '--as-of') { opts.asOf = argv[++i] ?? ''; }
    else if (a === '--json') { opts.json = true; }
    else if (a === '--help' || a === '-h') { opts.help = true; }
    else throw new Error(`未知参数：${a}`);
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`参数错误：${e.message}`);
    return 1;
  }
  if (opts.help) {
    console.log('用法：node scripts/validate.mjs [--csv <路径>] [--coverage <路径>] [--as-of YYYY-MM-DD] [--json]\n默认基准日为当前 UTC 日期；--as-of 仅用于复核历史不可变版本。');
    return 0;
  }

  let csvText = '';
  let coverage = null;
  try {
    csvText = fs.readFileSync(opts.csv, 'utf8');
  } catch (e) {
    console.error(`无法读取 CSV：${opts.csv}（${e.message}）`);
    return 1;
  }
  try {
    coverage = JSON.parse(fs.readFileSync(opts.coverage, 'utf8'));
  } catch (e) {
    console.error(`无法读取覆盖配置：${opts.coverage}（${e.message}）`);
    return 1;
  }

  const res = validateCard({ csvText, coverage, asOf: opts.asOf });
  if (opts.json) {
    console.log(JSON.stringify({ ok: res.ok, header: HEADER, asOf: opts.asOf, stats: res.stats, errors: res.errors }, null, 2));
  } else if (res.ok) {
    console.log(`price-card.csv 发布校验通过 ✅`);
    console.log(`  基准日：${opts.asOf}（核对有效期 30 天）`);
    console.log(`  行数：${res.stats.rows} 行（固定 ${HEADER.length} 列）`);
    console.log(`  产品分布：${Object.entries(res.stats.products).map(([k, v]) => `${k}=${v}`).join('，')}`);
    console.log(`  来源类别：official=${res.stats.sourceKind.official || 0}，official-secondary=${res.stats.sourceKind['official-secondary'] || 0}，historical-first-party=${res.stats.sourceKind['historical-first-party'] || 0}`);
    console.log(`  生命周期：current=${res.stats.lifecycle.current || 0}，legacy=${res.stats.lifecycle.legacy || 0}；长上下文基础行：${res.stats.longContextBaseRows}`);
    console.log(`  厂商覆盖：${res.stats.vendors.join(', ')}（基线十家 + 配置归属检查均通过）`);
  } else {
    console.error(`price-card.csv 发布校验失败 ❌（共 ${res.errors.length} 个问题，基准日 ${opts.asOf}）`);
    for (const e of res.errors) {
      const where = [e.scope, e.priceId, e.column].filter(Boolean).join(' | ');
      console.error(`  - [${where}] ${e.message}`);
    }
  }
  return res.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
