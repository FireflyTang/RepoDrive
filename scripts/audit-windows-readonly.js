'use strict';

const path = require('node:path');
const asar = require('@electron/asar');

const archive = path.join(__dirname, '..', 'dist', 'windows-readonly', 'win-unpacked', 'resources', 'app.asar');
const entries = asar.listPackage(archive).map((entry) => entry.replace(/\\/g, '/'));
const allowed = new Set([
  '/local-repository.js', '/file-history.js', '/windows-request-policy.js', '/github-read-service.js', '/main.js', '/package.json', '/preload.js', '/renderer',
  '/renderer/app.js', '/renderer/index.html', '/renderer/styles.css',
  '/repodrive.config.json', '/settings-store.js', '/validation.js'
]);
const forbidden = /repo:delete|repo:clearFiles|repo:clearHistory|deleteFile|repo:upload|uploadFiles|uploadDirectory|uploadFile|uploadDropped|repo:rename|method\s*:\s*['"`]PUT/i;

for (const entry of entries) {
  if (!allowed.has(entry)) throw new Error(`Windows 包含白名单外文件: ${entry}`);
  if (entry === '/renderer') continue;
  const content = asar.extractFile(archive, entry.slice(1)).toString();
  if (/method\s*:\s*['"`](?:POST|PATCH|DELETE|PUT)/i.test(content)) throw new Error(`Windows 清理模块以外出现新增写入: ${entry}`);
  if (forbidden.test(content)) throw new Error(`Windows 包含上传功能: ${entry}`);
}

const local = asar.extractFile(archive, 'local-repository.js').toString();
if (/commitChanges|retryPush|pushUnlocked|\['push'/.test(local)) throw new Error('Windows 本地仓库包含远端写入功能');

const service = asar.extractFile(archive, 'github-read-service.js').toString();
if (!service.includes('assertWindowsRequest(apiPath, options, config)')) throw new Error('Windows 请求白名单缺失');

console.log(`Windows 无上传审计通过：${entries.length} 个条目，只允许读取和下载，不包含远端写入实现或 CLI。`);
