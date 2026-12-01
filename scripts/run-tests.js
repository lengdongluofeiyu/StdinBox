// 跨 Node 版本运行编译产物中的单元测试。
// 之所以不直接写 `node --test "dist/test/*.test.js"`：glob 参数从 Node 21 起才被
// `node --test` 支持，Node 20 会把模式当成字面路径并报 “Could not find”。
// 这里显式展开文件列表，Node 20 / 22 / 24 行为一致。
'use strict';

const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

const testDir = join(__dirname, '..', 'dist', 'test');

let entries;
try {
  entries = readdirSync(testDir);
} catch {
  console.error(`找不到测试目录 ${testDir}，请先运行 npm run compile。`);
  process.exit(1);
}

const files = entries
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => join(testDir, name));

if (files.length === 0) {
  console.error(`${testDir} 下没有 .test.js 文件，请先运行 npm run compile。`);
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(result.status ?? 1);
