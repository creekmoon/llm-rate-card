/**
 * 自动 Release 辅助脚本（仅供维护与 CI 使用，不对外提供运行时 SDK）。
 * 复用 scripts/lib/csv.mjs 的严格解析器，按 card_revision 生成不可变 CSV Release。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HEADER, parseCsvStrict } from './lib/csv.mjs';

const REVISION_PATTERN = /^\d{4}-\d{2}-\d{2}\.[1-9]\d*$/;
const DIFF_EXCLUDED_FIELDS = new Set(['card_revision']);
const MAX_NOTES_LENGTH = 60000;
const MAX_ITEM_LINES = 200;

export function revisionTag(cardRevision) {
  if (!REVISION_PATTERN.test(String(cardRevision || ''))) {
    throw new Error(`非法 card_revision：${cardRevision}`);
  }
  return `card-${cardRevision}`;
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function parsePriceCard(text) {
  const { records } = parseCsvStrict(text);
  if (!records.length || records[0].length !== HEADER.length || !HEADER.every((key, index) => records[0][index] === key)) {
    throw new Error('CSV 首行不是固定的 28 列表头');
  }
  return records.slice(1).map((record, index) => {
    if (record.length !== HEADER.length) throw new Error(`CSV 第 ${index + 2} 行字段数为 ${record.length}，预期 ${HEADER.length}`);
    return Object.fromEntries(HEADER.map((key, i) => [key, record[i]]));
  });
}

export function revisionOf(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('CSV 至少需要一行价格记录才能读取 card_revision');
  }
  const revision = rows[0].card_revision;
  if (!REVISION_PATTERN.test(String(revision || ''))) {
    throw new Error(`非法 card_revision：${revision}`);
  }
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index].card_revision !== revision) {
      throw new Error(`card_revision 不一致：第 1 行 ${revision}，第 ${index + 1} 行 ${rows[index].card_revision}`);
    }
  }
  return revision;
}

/**
 * 发布决策（纯函数）。
 * 规则：只发新 card_revision；CSV 变更必须推进版本；同版本幂等跳过；任何不一致均拒绝覆盖。
 */
export function decideRelease(input) {
  const {
    tag,
    currentRevision,
    currentSha256,
    previousRevision = null,
    csvChanged = false,
    tagExists = false,
    releaseExists = false,
    assetSha256 = null,
  } = input;

  if (csvChanged && previousRevision && previousRevision === currentRevision) {
    throw new Error(`price-card.csv 已变更，但 card_revision 仍为 ${currentRevision}；请先按更新规则推进 card_revision`);
  }

  if (releaseExists) {
    if (!tagExists) {
      throw new Error(`Release ${tag} 已存在但对应远端 Tag 缺失，请人工核对`);
    }
    if (!assetSha256 || assetSha256 !== currentSha256) {
      throw new Error(`Release ${tag} 已存在，但 price-card.csv 附件缺失或 SHA256 不一致；不可变版本禁止覆盖`);
    }
    return { action: 'skip', reason: `Release ${tag} 已存在且附件 SHA256 一致，幂等跳过` };
  }

  if (tagExists && !releaseExists) {
    throw new Error(`远端 Tag ${tag} 已存在但 Release 不存在；为保留不可变语义，请人工核对后再处理`);
  }

  if (previousRevision === currentRevision && !csvChanged) {
    return { action: 'publish', reason: `当前版本 ${currentRevision} 尚未发布且 CSV 未变更，允许首发或补发` };
  }

  return { action: 'publish', reason: `发布新修订号 ${currentRevision}（Tag ${tag}）` };
}

function indexByPriceId(rows, label) {
  const map = new Map();
  for (const row of rows) {
    if (!row.price_id) throw new Error(`${label} 存在缺少 price_id 的行`);
    if (map.has(row.price_id)) throw new Error(`${label} 存在重复 price_id：${row.price_id}`);
    map.set(row.price_id, row);
  }
  return map;
}

/** 按 price_id 对比两个 CSV；card_revision 是整表批次号，不计入行级字段差异。 */
export function diffPriceCards(previousRows, currentRows) {
  const previousMap = indexByPriceId(previousRows || [], '上一版');
  const currentMap = indexByPriceId(currentRows || [], '当前版');
  const added = [];
  const removed = [];
  const changed = [];
  const fields = HEADER.filter((field) => !DIFF_EXCLUDED_FIELDS.has(field));

  for (const [priceId, row] of currentMap) {
    if (!previousMap.has(priceId)) {
      added.push({ price_id: priceId, row });
      continue;
    }
    const before = previousMap.get(priceId);
    const changes = [];
    for (const field of fields) {
      if ((before[field] ?? '') !== (row[field] ?? '')) {
        changes.push({ field, before: before[field] ?? '', after: row[field] ?? '' });
      }
    }
    if (changes.length) changed.push({ price_id: priceId, row, changes });
  }

  for (const priceId of previousMap.keys()) {
    if (!currentMap.has(priceId)) removed.push({ price_id: priceId, row: previousMap.get(priceId) });
  }

  const byId = (left, right) => left.price_id.localeCompare(right.price_id);
  return {
    added: added.sort(byId),
    removed: removed.sort(byId),
    changed: changed.sort(byId),
  };
}

function escapeMarkdownInline(value) {
  return String(value ?? '').replace(/`/g, '\\`').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function displayValue(value) {
  const text = String(value ?? '');
  return text === '' ? '（空）' : `\`${escapeMarkdownInline(text)}\``;
}

function appendSection(lines, title, items, renderItem) {
  lines.push(`## ${title}`, '');
  if (!items.length) {
    lines.push('无。', '');
    return;
  }
  const visible = items.slice(0, MAX_ITEM_LINES);
  for (const item of visible) lines.push(renderItem(item));
  if (items.length > visible.length) {
    lines.push(`- …其余 ${items.length - visible.length} 项省略，完整差异见本版本 CSV。`);
  }
  lines.push('');
}

export function renderReleaseNotes(input) {
  const {
    tag,
    currentRevision,
    currentSha256,
    currentRows,
    previousTag = null,
    previousRevision = null,
    diff = null,
  } = input;

  const revisionOfCurrent = revisionOf(currentRows);
  if (revisionOfCurrent !== currentRevision) {
    throw new Error(`传入修订号 ${currentRevision} 与 CSV 内 ${revisionOfCurrent} 不一致`);
  }

  const lines = [
    `大模型 Token 价卡不可变发布 \`${tag}\`（\`card_revision=${currentRevision}\`）。`,
    '',
    `- CSV 行数：${currentRows.length}`,
    `- CSV SHA256：\`${currentSha256}\``,
    `- 固定下载：\`https://github.com/creekmoon/llm-rate-card/releases/download/${tag}/price-card.csv\``,
    '',
  ];

  if (!previousTag || !diff) {
    const products = new Map();
    for (const row of currentRows) products.set(row.product, (products.get(row.product) || 0) + 1);
    const summary = [...products.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => `${name}=${count}`).join('，');
    lines.push('## 首个发布版本', '', `本发布建立不可变基线。产品分布：${summary}。`, '');
  } else {
    lines.push(
      `- 对比上一发布：\`${previousTag}\`（\`card_revision=${previousRevision}\`）→ \`${currentRevision}\``,
      `- 行级变化：新增 ${diff.added.length} 条 · 删除 ${diff.removed.length} 条 · 修改 ${diff.changed.length} 条`,
      '',
    );

    const sections = [
      ['新增条目', diff.added, (entry) => `- \`${escapeMarkdownInline(entry.price_id)}\`：输入 ${displayValue(entry.row.input_usd_per_million)}，输出 ${displayValue(entry.row.output_usd_per_million)}`],
      ['删除条目', diff.removed, (entry) => `- \`${escapeMarkdownInline(entry.price_id)}\``],
    ];
    for (const [title, items, renderItem] of sections) {
      appendSection(lines, title, items, renderItem);
    }

    lines.push('## 修改条目', '');
    if (!diff.changed.length) {
      lines.push('无。', '');
    } else {
      const visible = diff.changed.slice(0, MAX_ITEM_LINES);
      for (const entry of visible) {
        lines.push(`### \`${escapeMarkdownInline(entry.price_id)}\``, '');
        for (const change of entry.changes) {
          lines.push(`- \`${change.field}\`：${displayValue(change.before)} → ${displayValue(change.after)}`);
        }
        lines.push('');
      }
      if (diff.changed.length > visible.length) {
        lines.push(`其余 ${diff.changed.length - visible.length} 条修改省略，完整差异见本版本 CSV。`, '');
      }
    }
  }

  lines.push('> 已发布版本与附件不原地覆盖；只包含公开牌价，消费方固定版本时请使用上述固定链接。', '');
  const output = lines.join('\n');
  if (output.length > MAX_NOTES_LENGTH) {
    return `${output.slice(0, MAX_NOTES_LENGTH - 80)}\n\n> 内容过长已截断，完整差异见版本附件 CSV。\n`;
  }
  return output;
}

function runCommand(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

function withTempDir(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-rate-card-release-'));
  try {
    return callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function tryRun(command, args) {
  try {
    return { ok: true, status: 0, stdout: runCommand(command, args), stderr: '', message: '' };
  } catch (error) {
    const stdout = error.stdout == null ? '' : (Buffer.isBuffer(error.stdout) ? error.stdout.toString('utf8') : String(error.stdout));
    const stderr = error.stderr == null ? '' : (Buffer.isBuffer(error.stderr) ? error.stderr.toString('utf8') : String(error.stderr));
    return {
      ok: false,
      status: typeof error.status === 'number' ? error.status : -1,
      stdout,
      stderr,
      message: String(error.message || error),
    };
  }
}

function isNotFoundError(stderr) {
  return /release not found|not found/i.test(stderr) && !/repository not found/i.test(stderr);
}

function remoteTagExists(tag) {
  const result = tryRun('git', ['ls-remote', '--exit-code', '--tags', 'origin', `refs/tags/${tag}`]);
  if (result.ok) return { exists: result.stdout.trim().length > 0, stdout: result.stdout };
  // git ls-remote --exit-code 未匹配时退出码固定为 2，stdout/stderr 均为空。
  if (result.status === 2) return { exists: false, stdout: '' };
  throw new Error(`查询远端 Tag ${tag} 失败：${result.stderr.trim() || result.message}`);
}

function remoteReleaseExists(tag) {
  const result = tryRun('gh', ['release', 'view', tag, '--json', 'tagName']);
  if (result.ok) return true;
  if (isNotFoundError(result.stderr)) return false;
  throw new Error(`查询 Release ${tag} 失败：${result.stderr.trim() || result.message}`);
}

function downloadReleaseAsset(tag) {
  return withTempDir((dir) => {
    runCommand('gh', ['release', 'download', tag, '--pattern', 'price-card.csv', '--dir', dir]);
    const filePath = path.join(dir, 'price-card.csv');
    if (!fs.existsSync(filePath)) throw new Error(`Release ${tag} 缺少 price-card.csv 附件`);
    return fs.readFileSync(filePath, 'utf8');
  });
}

function latestPublishedTag() {
  const result = tryRun('gh', ['release', 'view', '--json', 'tagName', '--jq', '.tagName']);
  if (result.ok) return result.stdout.trim() || null;
  if (isNotFoundError(result.stderr)) return null;
  throw new Error(`查询最新 Release 失败：${result.stderr.trim() || result.message}`);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith('--')) throw new Error(`未知参数：${token}`);
    const key = token.slice(2);
    options[key] = rest[index + 1] ?? '';
    index += 1;
  }
  return { command, options };
}

function writeGithubOutput(values) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${String(value)}`);
  fs.appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

function commandPlan() {
  const currentText = fs.readFileSync('price-card.csv', 'utf8');
  const currentRows = parsePriceCard(currentText);
  const currentRevision = revisionOf(currentRows);
  const currentSha256 = sha256Hex(currentText);
  const tag = revisionTag(currentRevision);

  const parentResult = tryRun('git', ['rev-parse', '--verify', 'HEAD^']);
  const parentSha = parentResult.ok ? parentResult.stdout.trim() : null;
  let previousRevision = null;
  let csvChanged = false;
  if (parentSha) {
    const diffResult = tryRun('git', ['diff', '--quiet', parentSha, 'HEAD', '--', 'price-card.csv']);
    if (!diffResult.ok && diffResult.status !== 1) throw new Error(`检查 CSV 差异失败：${diffResult.stderr || diffResult.message}`);
    csvChanged = diffResult.status === 1;
    const parentCsv = tryRun('git', ['show', `${parentSha}:price-card.csv`]);
    if (parentCsv.ok) previousRevision = revisionOf(parsePriceCard(parentCsv.stdout));
  }

  const remoteTag = remoteTagExists(tag);
  const releaseExists = remoteReleaseExists(tag);
  const assetSha256 = releaseExists ? sha256Hex(downloadReleaseAsset(tag)) : null;

  const decision = decideRelease({
    tag,
    currentRevision,
    currentSha256,
    previousRevision,
    csvChanged,
    tagExists: remoteTag.exists,
    releaseExists,
    assetSha256,
  });

  const previousTag = latestPublishedTag();
  writeGithubOutput({
    should_release: decision.action === 'publish' ? 'true' : 'false',
    tag,
    current_revision: currentRevision,
    previous_tag: previousTag || '',
  });
  console.log(`[release plan] ${decision.action}: ${decision.reason}`);
}

function commandNotes(options) {
  const tag = options.tag || `card-${revisionOf(parsePriceCard(fs.readFileSync('price-card.csv', 'utf8')))}`;
  const currentText = fs.readFileSync('price-card.csv', 'utf8');
  const currentRows = parsePriceCard(currentText);
  const currentRevision = revisionOf(currentRows);
  const previousTag = options['previous-tag'] ? options['previous-tag'].trim() : '';

  let previousRows = null;
  let previousRevision = null;
  if (previousTag) {
    previousRows = parsePriceCard(downloadReleaseAsset(previousTag));
    previousRevision = revisionOf(previousRows);
  } else if (options['previous-csv']) {
    previousRows = parsePriceCard(fs.readFileSync(options['previous-csv'], 'utf8'));
    previousRevision = revisionOf(previousRows);
  }

  const notes = renderReleaseNotes({
    tag: `card-${currentRevision}`,
    currentRevision,
    currentSha256: sha256Hex(currentText),
    currentRows,
    previousTag: previousRows ? (previousTag || `card-${previousRevision}`) : null,
    previousRevision,
    diff: previousRows ? diffPriceCards(previousRows, currentRows) : null,
  });

  if (!options.output) throw new Error('缺少 --output 路径');
  fs.writeFileSync(options.output, notes, 'utf8');
  console.log(`Release Notes 已写入 ${options.output}`);
}

function commandVerify(options) {
  const tag = options.tag;
  const expectedSha = options.sha;
  const expectedCsvSha256 = options['csv-sha256'];
  if (!tag || !expectedSha || !expectedCsvSha256) throw new Error('verify 需要 --tag、--sha 与 --csv-sha256');

  const direct = tryRun('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`]);
  const peeled = tryRun('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}^{}`]);
  if (!direct.ok || !peeled.ok || !direct.stdout.trim()) throw new Error(`发布校验失败：远端不存在 Tag ${tag}`);
  const commitSha = (peeled.stdout.trim().split(/\s+/)[0] || direct.stdout.trim().split(/\s+/)[0]).toLowerCase();
  if (commitSha !== expectedSha.toLowerCase()) {
    throw new Error(`发布校验失败：Tag ${tag} 指向 ${commitSha}，预期 ${expectedSha}`);
  }

  const assetText = downloadReleaseAsset(tag);
  const actualCsvSha256 = sha256Hex(assetText);
  if (actualCsvSha256 !== expectedCsvSha256.toLowerCase()) {
    throw new Error(`发布校验失败：附件 SHA256=${actualCsvSha256}，预期 ${expectedCsvSha256}`);
  }
  console.log(`发布校验通过：${tag} → ${commitSha}，附件 SHA256 一致`);
}

function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === 'plan') commandPlan();
  else if (command === 'notes') commandNotes(options);
  else if (command === 'verify') commandVerify(options);
  else throw new Error(`未知子命令：${command || '（空）'}（支持 plan / notes / verify）`);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  try {
    main();
  } catch (error) {
    console.error(error.message || String(error));
    process.exitCode = 1;
  }
}
