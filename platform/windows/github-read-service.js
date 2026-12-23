'use strict';

const { net } = require('electron');
const { normalizeRepoPath } = require('./validation');

class GitHubReadService {
  constructor(getConfig) { this.getConfig = getConfig; }
  async request(apiPath, options = {}) {
    const config = this.getConfig();
    require('./windows-request-policy').assertWindowsRequest(apiPath, options, config);
    const headers = { Accept: options.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'RepoDrive-Windows/0.6', ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}) };
    const response = await net.fetch(`https://api.github.com${apiPath}`, { method:options.method||'GET',headers,body:options.body?JSON.stringify(options.body):undefined,cache:'no-store' });
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.json()).message || ''; } catch { detail = response.statusText; }
      let hint = '';
      const remaining = response.headers?.get('x-ratelimit-remaining');
      if (response.status === 429 || (response.status === 403 && (remaining === '0' || /rate limit|abuse detection/i.test(detail)))) {
        hint = 'GitHub 请求次数受限，请稍后重试';
        if (!config.token) hint += '；当前未使用 Token，可在连接设置中填写 Token 后重试';
      } else if (response.status === 401) {
        hint = 'Token 无效或已过期，请在连接设置中重新填写';
      } else if (response.status === 403) {
        if (/saml|single sign.on|sso/i.test(detail)) hint = '组织要求 SSO 授权，请为此 Token 完成组织授权';
        else if (!config.token) hint = 'GitHub 拒绝访问；当前未使用 Token，请检查连接设置';
        else hint = (options.method && options.method !== 'GET')
          ? 'GitHub 拒绝写入，请检查 Token 的仓库访问范围、Contents 读写权限及分支保护规则'
          : 'GitHub 拒绝读取，请检查 Token 是否选中此仓库，并具有 Contents 读取权限';
      } else if (response.status === 404) {
        hint = '找不到代码仓、分支或路径；私有仓也可能因 Token 无访问权限而返回此错误';
      }
      // Never echo credentials, even if an upstream error happens to contain one.
      const safeDetail = config.token ? detail.split(config.token).join('[已隐藏]') : detail;
      const error = new Error(`${hint || 'GitHub 请求失败'} (HTTP ${response.status})${safeDetail ? `：${safeDetail}` : ''}`);
      error.status = response.status;
      throw error;
    }
    if(options.raw)return Buffer.from(await response.arrayBuffer());return response.status===204?null:response.json();
  }
  prefix() { const c=this.getConfig(); return `/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}`; }
  async validateRepository() {
    const c=this.getConfig(); const repo=await this.request(this.prefix()); try { await this.request(`${this.prefix()}/branches/${encodeURIComponent(c.branch)}`); } catch(error) { if (!(error.status===404 && repo.size===0)) throw error; }
    return { fullName:repo.full_name, private:repo.private, defaultBranch:repo.default_branch, permissions:repo.permissions || {} };
  }
  async list(remotePath='') {
    const c=this.getConfig(); const clean=normalizeRepoPath(remotePath); const suffix=clean?`/${clean.split('/').map(encodeURIComponent).join('/')}`:'';
    const value=await this.request(`${this.prefix()}/contents${suffix}?ref=${encodeURIComponent(c.branch)}`); const rows=Array.isArray(value)?value:[value];
    return rows.map(({name,path,type,size,sha})=>({name,path,type,size,sha})).sort((a,b)=>(a.type===b.type?a.name.localeCompare(b.name):a.type==='dir'?-1:1));
  }
  async listRecent(remotePath = '') { return require('./file-history').listByRecentCommit(this, remotePath); }
  async readFile(remotePath) { const c=this.getConfig(); const encoded=normalizeRepoPath(remotePath).split('/').map(encodeURIComponent).join('/'); return this.request(`${this.prefix()}/contents/${encoded}?ref=${encodeURIComponent(c.branch)}`,{raw:true}); }

}

module.exports = { GitHubReadService };
