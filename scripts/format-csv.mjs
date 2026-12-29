#!/usr/bin/env node
/**
 * 格式化 price-card.csv（显式由维护者运行）：只调整格式，不改价格数值。
 *  - 按 price_id 的 UTF-8 字节序升序重排行；
 *  - 每行 aliases 按 | 拆分、去首尾空白、去重并按代码点升序重排；
 *  - 统一 UTF-8 无 BOM、CRLF 行尾、最小 RFC 4180 引号转义。
 *
 * 用法：node scripts/format-csv.mjs [--csv <路径>] [--check]
 *   --check：只检查是否已符合规范化格式（不写入），不一致时退出码为 1。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsvStrict, serializeCsvObjects, HEADER } from './lib/csv.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function normalizeCsvText(csvText) {
  const { records } = parseCsvStrict(csvText);
  if (!records.length || records[0].length !== 28 || HEADER.some((h, i) => records[0][i] !== h)) {
    throw new Error('表头不符合固定 28 列，拒绝格式化（先检查列名）');
  }
  const objs = records.slice(1).map((rec) => {
    if (rec.length !== 28) throw new Error(`存在字段数不为 28 的行：${rec[2] || rec.slice(0, 2).join(',')}`);
    const o = {};
    HEADER.forEach((k, i) => { o[k] = rec[i]; });
    if (o.aliases) {
      const seen = new Set();
      const items = o.aliases.split('|').map((s) => s.trim()).filter(Boolean).filter((s) => {
        const k = s.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      items.sort();
      o.aliases = items.join('|');
    }
    return o;
  });
  objs.sort((a, b) => Buffer.compare(Buffer.from(a.price_id, 'utf8'), Buffer.from(b.price_id, 'utf8')));
  return serializeCsvObjects(objs);
}

export function main(argv = process.argv.slice(2)) {
  let csvPath = path.join(REPO, 'price-card.csv');
  let checkOnly = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--csv') csvPath = path.resolve(argv[++i]);
    else if (argv[i] === '--check') checkOnly = true;
    else throw new Error(`未知参数：${argv[i]}`);
  }
  const before = fs.readFileSync(csvPath, 'utf8');
  const after = normalizeCsvText(before);
  if (before === after) {
    console.log(`格式已是规范形式：${csvPath}`);
    return 0;
  }
  if (checkOnly) {
    console.error(`格式未规范化（排序或 aliases 顺序不符）：${csvPath}。可运行 node scripts/format-csv.mjs 规范化。`);
    return 1;
  }
  fs.writeFileSync(csvPath, after, 'utf8');
  console.log(`已规范化格式（行序、aliases 排序、CRLF、最小引号），价格数值未改动：${csvPath}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
