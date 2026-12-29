import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  revisionTag,
  sha256Hex,
  parsePriceCard,
  revisionOf,
  decideRelease,
  diffPriceCards,
  renderReleaseNotes,
} from '../scripts/release.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CURRENT_TEXT = fs.readFileSync(path.join(REPO, 'price-card.csv'), 'utf8');
const CURRENT_ROWS = parsePriceCard(CURRENT_TEXT);
const CURRENT_REVISION = revisionOf(CURRENT_ROWS);
const CURRENT_SHA256 = sha256Hex(CURRENT_TEXT);

test('revisionTag 校验修订号格式并生成 card- 前缀 Tag', () => {
  assert.equal(revisionTag('2026-12-28.1'), 'card-2026-12-28.1');
  assert.throws(() => revisionTag('2026-12-28.0'), /非法 card_revision/);
  assert.throws(() => revisionTag('2026-12-28.01'), /非法 card_revision/);
});

test('revisionOf 拒绝空表与不一致的 card_revision', () => {
  assert.throws(() => revisionOf([]), /至少需要一行/);
  const mixed = CURRENT_ROWS.slice(0, 2).map((row, index) => ({ ...row, card_revision: index ? '2026-12-29.1' : CURRENT_REVISION }));
  assert.throws(() => revisionOf(mixed), /card_revision 不一致/);
});

test('CSV 改变但 card_revision 未推进时拒绝发布', () => {
  assert.throws(() => decideRelease({
    tag: 'card-2026-12-28.1',
    currentRevision: '2026-12-28.1',
    currentSha256: CURRENT_SHA256,
    previousRevision: '2026-12-28.1',
    csvChanged: true,
  }), /price-card\.csv 已变更，但 card_revision 仍为/);
});

test('新 card_revision 且远端不存在 Tag / Release 时发布', () => {
  const decision = decideRelease({
    tag: 'card-2026-12-29.1',
    currentRevision: '2026-12-29.1',
    currentSha256: CURRENT_SHA256,
    previousRevision: '2026-12-28.1',
    csvChanged: true,
  });
  assert.equal(decision.action, 'publish');
});

test('CSV 未变但当前版本尚未发布时允许首发或补发', () => {
  const decision = decideRelease({
    tag: `card-${CURRENT_REVISION}`,
    currentRevision: CURRENT_REVISION,
    currentSha256: CURRENT_SHA256,
    previousRevision: CURRENT_REVISION,
    csvChanged: false,
    tagExists: false,
    releaseExists: false,
  });
  assert.equal(decision.action, 'publish');
});

test('Release 与 Tag 已存在且附件 SHA256 一致时幂等跳过', () => {
  const decision = decideRelease({
    tag: `card-${CURRENT_REVISION}`,
    currentRevision: CURRENT_REVISION,
    currentSha256: CURRENT_SHA256,
    tagExists: true,
    releaseExists: true,
    assetSha256: CURRENT_SHA256,
  });
  assert.equal(decision.action, 'skip');
});

test('Release 已存在但附件 SHA256 不同或附件缺失时禁止覆盖', () => {
  assert.throws(() => decideRelease({
    tag: 'card-2026-12-28.1',
    currentRevision: '2026-12-28.1',
    currentSha256: CURRENT_SHA256,
    tagExists: true,
    releaseExists: true,
    assetSha256: '0'.repeat(64),
  }), /不可变版本禁止覆盖/);
  assert.throws(() => decideRelease({
    tag: 'card-2026-12-28.1',
    currentRevision: '2026-12-28.1',
    currentSha256: CURRENT_SHA256,
    tagExists: true,
    releaseExists: true,
    assetSha256: null,
  }), /不可变版本禁止覆盖/);
});

test('远端 Tag 存在但 Release 不存在时拒绝自动复用 Tag', () => {
  assert.throws(() => decideRelease({
    tag: 'card-2026-12-28.1',
    currentRevision: '2026-12-28.1',
    currentSha256: CURRENT_SHA256,
    tagExists: true,
    releaseExists: false,
  }), /Tag .* 已存在但 Release 不存在/);
});

test('diffPriceCards 按 price_id 识别新增、删除与字段变化，忽略整表 card_revision 差异并处理逗号引号', () => {
  const base = [
    { price_id: 'a/p1/g/m1/standard', model: 'm1', note: '含,逗号与"引号"', card_revision: '2026-12-28.1' },
    { price_id: 'a/p1/g/m2/standard', model: 'm2', note: 'keep', card_revision: '2026-12-28.1' },
    { price_id: 'a/p1/g/m3/standard', model: 'm3', note: 'same', card_revision: '2026-12-28.1' },
  ];
  const next = [
    { price_id: 'a/p1/g/m1/standard', model: 'm1', note: '含,逗号与"新引号"', card_revision: '2026-12-29.1' },
    { price_id: 'a/p1/g/m3/standard', model: 'm3', note: 'same', card_revision: '2026-12-29.1' },
    { price_id: 'a/p1/g/m4/standard', model: 'm4', note: 'new', card_revision: '2026-12-29.1' },
  ];
  const diff = diffPriceCards(base, next);
  assert.deepEqual(diff.added.map((entry) => entry.price_id), ['a/p1/g/m4/standard']);
  assert.deepEqual(diff.removed.map((entry) => entry.price_id), ['a/p1/g/m2/standard']);
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.changed[0].price_id, 'a/p1/g/m1/standard');
  assert.deepEqual(diff.changed[0].changes, [{ field: 'note', before: '含,逗号与"引号"', after: '含,逗号与"新引号"' }]);
});

test('Release Notes 首发含行数、SHA256 与固定下载链接；后续版本含逐项差异', () => {
  const firstNotes = renderReleaseNotes({
    tag: `card-${CURRENT_REVISION}`,
    currentRevision: CURRENT_REVISION,
    currentSha256: CURRENT_SHA256,
    currentRows: CURRENT_ROWS,
    previousTag: null,
    previousRevision: null,
    diff: null,
  });
  assert.ok(firstNotes.includes(CURRENT_REVISION));
  assert.ok(firstNotes.includes(CURRENT_SHA256));
  assert.ok(firstNotes.includes(`releases/download/card-${CURRENT_REVISION}/price-card.csv`));
  assert.ok(firstNotes.includes('首个发布版本'));

  const previousRows = CURRENT_ROWS.map((row, index) => ({
    ...row,
    card_revision: '2026-12-28.0',
    note: index === 1 ? `${row.note}（修改前）` : row.note,
  })).slice(1);
  const diff = diffPriceCards(previousRows, CURRENT_ROWS);
  const nextNotes = renderReleaseNotes({
    tag: `card-${CURRENT_REVISION}`,
    currentRevision: CURRENT_REVISION,
    currentSha256: CURRENT_SHA256,
    currentRows: CURRENT_ROWS,
    previousTag: 'card-2026-12-28.0',
    previousRevision: '2026-12-28.0',
    diff,
  });
  assert.ok(nextNotes.includes('card-2026-12-28.0'));
  assert.ok(nextNotes.includes('新增 1 条 · 删除 0 条 · 修改 1 条'));
  assert.ok(nextNotes.includes(diff.changed[0].price_id));
});

test('当前真实 CSV 能通过严格解析并生成首发 Release Notes', () => {
  assert.equal(CURRENT_ROWS.length, 222);
  assert.match(CURRENT_REVISION, /^\d{4}-\d{2}-\d{2}\.[1-9]\d*$/);
  assert.ok(renderReleaseNotes({
    tag: `card-${CURRENT_REVISION}`,
    currentRevision: CURRENT_REVISION,
    currentSha256: CURRENT_SHA256,
    currentRows: CURRENT_ROWS,
  }).length > 100);
});
