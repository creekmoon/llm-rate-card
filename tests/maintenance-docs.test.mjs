import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as officialParsers from '../scripts/lib/official-parsers.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (name) => fs.readFileSync(path.join(REPO, name), 'utf8');
const readJson = (name) => JSON.parse(readRepo(name));

const RULE = readRepo('rules/价卡更新_rule.md');
const COVERAGE = readJson('config/coverage.json');
const REFERENCES = readJson('config/probe-sources.json');
const SKIPPED_DIRS = new Set(['.git', '.tmp', '.probe-cache', 'node_modules', 'artifacts']);
const TEXT_EXTENSION = /\.(?:md|mjs|json|ya?ml|csv|txt)$/i;
const PARSER_IMPLEMENTATIONS = {
  openai: 'parseOpenAIPricing', anthropic: 'parseAnthropicPricing', google: 'parseGooglePricing',
  deepseek: 'parseDeepSeekPricing', kimi: 'parseKimiPricing', minimax: 'parseMiniMaxPricing',
  xai: 'parseXaiPricing', zai: 'parseZaiPricing', meta: 'parseMetaPricing', amazon: 'parseAmazonErgoModelCard',
  'openai-deprecations': 'parseOpenAIDeprecations', 'anthropic-deprecations': 'parseAnthropicDeprecations',
  'google-deprecations': 'parseGoogleDeprecations', 'grok-build-summary': 'parseGrokBuildSummary',
  'grok-build-model': 'parseGrokBuildModelPage', 'llms-txt-links': 'parseGrokBuildModelIndex',
};

function listPublicTextFiles(dir = REPO, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIPPED_DIRS.has(entry.name)) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listPublicTextFiles(path.join(dir, entry.name), relative));
    } else if (TEXT_EXTENSION.test(entry.name) || ['LICENSE', '.gitattributes', '.gitignore'].includes(entry.name)) {
      out.push(relative);
    }
  }
  return out;
}

function collectRegisteredSources(coverage) {
  const sources = [];
  for (const vendor of coverage.vendors) {
    for (const url of vendor.officialPages) {
      sources.push({ sourceId: vendor.sourceId, url, fetchMode: vendor.fetchMode, parser: vendor.parser });
    }
    for (const source of vendor.lifecycleSources || []) sources.push(source);
  }
  for (const product of Object.values(coverage.productSources || {})) {
    if (!product || typeof product !== 'object' || Array.isArray(product)) continue;
    sources.push({ sourceId: product.sourceId });
    for (const role of ['summary', 'modelIndex']) {
      if (product[role]) sources.push(product[role]);
    }
    if (product.modelPage) sources.push({ ...product.modelPage, url: product.modelPage.urlPrefix });
  }
  for (const source of Object.values(REFERENCES.sources)) sources.push(source);
  return sources;
}

test('全部公开文本文件不包含本机路径，Rule 不依赖首版源项目', () => {
  const patterns = [
    // 盘符前不能是字母，避免把 URL 的协议分隔符误判成 Windows 路径。
    ['Windows 绝对路径', /(?:^|[^A-Za-z])[A-Za-z]:[\\/]/],
    ['Unix 用户目录', /(?:^|[\s`"'])\/(?:home|Users)\//],
    ['UNC 路径', /\\\\[A-Za-z0-9._$-]+\\[A-Za-z0-9._$-]+/],
    ['本地 file URL', /\bfile:\/\//i],
  ];
  const files = listPublicTextFiles().filter((name) => name !== 'tests/maintenance-docs.test.mjs');
  assert.ok(files.length > 20);
  for (const name of files) {
    const text = readRepo(name);
    for (const [label, pattern] of patterns) {
      assert.equal(pattern.test(text), false, `${name} 含${label}`);
    }
  }
  assert.equal(RULE.includes('dsh-token-statistics'), false);
  assert.equal(RULE.includes('cursor-usage-analysis'), false);
  assert.equal(RULE.includes('直接复制给 Agent'), false);
  assert.equal(readRepo('README.md').includes('整段复制提示词'), false);
});

test('Rule 来源速查与机器配置中的 sourceId、URL、fetchMode、parser 完全同步', () => {
  const tableLines = RULE.split(/\r?\n/).filter((line) => line.startsWith('| `'));
  for (const source of collectRegisteredSources(COVERAGE)) {
    assert.ok(source.sourceId, '每个登记来源都必须有 sourceId');
    const row = tableLines.find((line) => line.split('|')[1]?.trim() === `\`${source.sourceId}\``);
    assert.ok(row, `Rule 未登记 ${source.sourceId}`);
    for (const field of ['url', 'fetchMode', 'parser']) {
      if (source[field] === undefined) continue;
      assert.ok(row.includes(`\`${source[field]}\``), `Rule 的 ${source.sourceId} 同行未同步 ${field}=${source[field]}`);
    }
    if (source.parser) {
      const exportName = PARSER_IMPLEMENTATIONS[source.parser];
      assert.ok(exportName, `${source.parser} 没有解析器实现映射`);
      assert.equal(typeof officialParsers[exportName], 'function', `${source.parser} 对应导出 ${exportName} 不存在`);
    }
  }

  // 新产品可以只先登记身份；不得因为没有 Cursor 专属角色而让一致性检查崩溃。
  const extended = structuredClone(COVERAGE);
  extended.productSources['example-api'] = { sourceId: 'example.product', priceProducts: ['example-api'] };
  const extendedSources = collectRegisteredSources(extended);
  assert.ok(extendedSources.some((source) => source.sourceId === 'example.product'));
});

test('首版迁移金样使用仓内自包含夹具', () => {
  const fixture = readJson('tests/fixtures/initial-migration-keys.json');
  assert.equal(fixture.keys.length, 77);
  assert.equal(new Set(fixture.keys).size, 77);
  const golden = readRepo('tests/golden.test.mjs');
  assert.equal(golden.includes('initial-migration-keys.json'), true);
  assert.equal(/(?:^|[^A-Za-z])[A-Za-z]:[\\/]/.test(golden), false);
});
