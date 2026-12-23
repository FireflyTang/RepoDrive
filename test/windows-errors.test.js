'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function failure({ status = 403, message = 'Forbidden', remaining = '10', token = 'test-secret', method = 'GET' } = {}) {
  const module = { exports: {} };
  const filename = path.join(__dirname, '../platform/windows/github-read-service.js');
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, Buffer,
    require(name) {
      if (name === 'electron') return { net: { fetch: async () => ({ ok: false, status, headers: { get: key => key === 'x-ratelimit-remaining' ? remaining : null }, json: async () => ({ message }) }) } };
      return require(path.join(path.dirname(filename), name));
    }
  });
  const service = new module.exports.GitHubReadService(() => ({ owner: 'owner', repo: 'repo', branch: 'main', token }));
  try { await service.request('/repos/owner/repo/contents/file', method === 'GET' ? {} : { method, body: { message: 'Delete file', sha: 'abc', branch: 'main' } }); }
  catch (error) { return error; }
  assert.fail('Expected request failure');
}

test('Windows distinguishes primary and secondary limits from permissions', async () => {
  assert.match((await failure({ remaining: '0', token: '' })).message, /请求次数受限.*未使用 Token/);
  assert.match((await failure({ message: 'You have exceeded a secondary rate limit' })).message, /请求次数受限/);
  assert.match((await failure({ status: 429 })).message, /请求次数受限/);
});

test('Windows reports read, write, SSO and invalid credentials separately', async () => {
  assert.match((await failure()).message, /Contents 读取权限.*HTTP 403.*Forbidden/);
  assert.match((await failure({ method: 'DELETE' })).message, /Windows/);
  assert.match((await failure({ message: 'SAML enforcement' })).message, /SSO/);
  assert.match((await failure({ status: 401 })).message, /Token 无效或已过期/);
  assert.match((await failure({ status: 404 })).message, /私有仓/);
});

test('Windows preserves HTTP status and hides credentials from upstream errors', async () => {
  const error = await failure({ message: 'Forbidden test-secret' });
  assert.equal(error.status, 403);
  assert.doesNotMatch(error.message, /test-secret/);
  assert.match(error.message, /已隐藏/);
});
