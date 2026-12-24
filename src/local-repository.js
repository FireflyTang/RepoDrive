'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

function hasPendingChanges(status) {
  return status.split('\0').filter(Boolean).some(entry => !(entry.startsWith('?? ') && entry.slice(3).split('/').pop() === '.DS_Store'));
}

// A checkout is owned by the application. All calls that modify it are serialized.
class LocalRepository {
  constructor(directory, { remote, branch, token = '', readOnly = false, proxy = '' }) {
    this.directory = directory;
    this.remote = remote;
    this.branch = branch;
    this.token = token;
    this.proxy = proxy;
    this.readOnly = readOnly;
    this.queue = Promise.resolve();
  }
  serial(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }
  async git(args, { network = false, signal } = {}) {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_TRACE: '0', GIT_TRACE_CURL: '0', GIT_CURL_VERBOSE: '0' };
    // Supply credentials only to this process, not in repository configuration or arguments.
    if (network && this.token) {
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
      env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${this.token}`).toString('base64')}`;
    }
    if (network && this.proxy) { env.HTTPS_PROXY = this.proxy; env.HTTP_PROXY = this.proxy; }
    try {
      const { stdout } = await exec('git', ['-C', this.directory, ...args], { env, signal, maxBuffer: 16 * 1024 * 1024, timeout: 120000 });
      return stdout;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error.code === 'ENOENT') throw new Error('未找到 Git，请先安装 Git 并重启 RepoDrive。');
      const auth = this.token ? Buffer.from(`x-access-token:${this.token}`).toString('base64') : '';
      const message = String(error.stderr || error.message || 'Git 操作失败').replaceAll(this.token || '\u0000', '[已隐藏]').replaceAll(auth || '\u0000', '[已隐藏]');
      throw new Error(`Git 操作失败：${message.trim()}`);
    }
  }
  async initialize() {
    await fs.mkdir(this.directory, { recursive: true });
    try { await fs.access(path.join(this.directory, '.git')); }
    catch {
      const existing = await fs.readdir(this.directory);
      if (existing.length) throw new Error('本地仓库目录非空，无法初始化。');
      await this.git(['init']);
      await this.git(['remote', 'add', 'origin', this.remote]);
    }
    const actual = (await this.git(['config', '--get', 'remote.origin.url'])).trim();
    if (actual !== this.remote) throw new Error('本地仓库地址不匹配。');
  }
  async sync() { return this.serial(() => this.syncUnlocked()); }
  async syncUnlocked(signal) {
      signal?.throwIfAborted();
      await this.initialize();
      const status = await this.git(['status', '--porcelain', '-z', '--untracked-files=all']);
      if (hasPendingChanges(status)) throw new Error('本地有未同步的修改，请先处理后再刷新。');
      try { await this.git(['fetch', '--no-tags', 'origin', `refs/heads/${this.branch}`], { network: true, signal }); }
      catch (error) {
        const refs = (await this.git(['ls-remote', '--heads', 'origin'], { network: true, signal })).trim();
        let head = ''; try { head = (await this.git(['rev-parse', '--verify', 'HEAD'])).trim(); } catch {}
        if (refs || head) throw error;
        await fs.writeFile(path.join(this.directory, '.git', 'repodrive-synced'), 'EMPTY');
        return null;
      }
      // A failed push leaves a local commit that must never be silently reset.
      let head = '';
      try { head = (await this.git(['rev-parse', '--verify', 'HEAD'])).trim(); } catch {}
      let prior = '';
      try { prior = (await fs.readFile(path.join(this.directory, '.git', 'repodrive-synced'), 'utf8')).trim(); } catch {}
      if (head && prior && head !== prior) throw new Error('本地有未推送的提交，请先重试推送。');
      if (head && !prior) throw new Error('无法确认本地提交状态，已停止同步。');
      const fetched = (await this.git(['rev-parse', 'FETCH_HEAD'])).trim();
      if (head && head === fetched) return head;
      await this.git(['checkout', '-B', 'repodrive-local', 'FETCH_HEAD']);
      await this.git(['reset', '--hard', 'FETCH_HEAD']);
      const current = (await this.git(['rev-parse', 'HEAD'])).trim();
      await fs.writeFile(path.join(this.directory, '.git', 'repodrive-synced'), current);
      return current;
  }
  safePath(relative = '') {
    const parts = String(relative).split('/').filter(Boolean);
    if (parts.some(x => x === '.' || x === '..' || x.toLowerCase() === '.git' || x.includes('\\'))) throw new Error('文件路径无效。');
    return parts.join('/');
  }
  async list(relative = '') {
    const clean = this.safePath(relative);
    let result;
    try { result = await this.git(['ls-tree', '-l', '-z', clean ? `HEAD:${clean}` : 'HEAD']); }
    catch (error) { try { await this.git(['rev-parse', '--verify', 'HEAD']); } catch { return []; } if (clean) { try { await this.git(['cat-file', '-e', `HEAD:${clean}`]); } catch { return []; } } throw error; }
    const rows = [];
    for (const entry of result.split('\0').filter(Boolean)) {
      const match = /^(\d+) (blob|tree|commit) ([0-9a-f]+)\s+(-|\d+)\t([\s\S]+)$/.exec(entry);
      if (!match || match[1] === '120000' || match[2] === 'commit') continue;
      const name = match[5];
      if (!clean && name === '.repodrive') continue;
      const itemPath = [clean, name].filter(Boolean).join('/');
      rows.push({ name, path: itemPath, type: match[2] === 'tree' ? 'dir' : 'file', size: match[4] === '-' ? 0 : Number(match[4]), sha: match[3], updatedAt: null });
    }
    if (rows.length) {
      // One bounded history walk supplies the latest change for most entries.
      // Fall back to per-path history for entries older than the window.
      const byName = new Map(rows.map(row => [row.name, row]));
      let history = '';
      try { history = await this.git(['log', '-256', '--format=%x00%cI %P%x00', '--name-only', '-z', '--no-renames', '--', clean || '.']); } catch { /* use per-path lookup */ }
      const parts = history.split('\0'); let date = null; let firstPath = false;
      for (let i = 0; i < parts.length; i++) {
        if (!parts[i] && /^\d{4}-\d\d-\d\dT/.test(parts[i + 1] || '') && parts[i + 2] === '') {
          const [timestamp, ...parents] = parts[++i].split(' ').filter(Boolean);
          // Per-path Git history simplifies merges differently from a directory walk.
          // Resolve remaining entries individually rather than misreporting their dates.
          if (parents.length > 1) break;
          date = timestamp; i++; firstPath = true; continue;
        }
        let changed = parts[i];
        if (firstPath && changed.startsWith('\n')) changed = changed.slice(1);
        if (!changed) continue;
        firstPath = false;
        const prefix = clean ? `${clean}/` : '';
        if (!date || !changed.startsWith(prefix)) continue;
        const row = byName.get(changed.slice(prefix.length).split('/')[0]);
        if (row && !row.updatedAt) row.updatedAt = date;
      }
      for (const row of rows) if (!row.updatedAt) {
        const last = (await this.git(['log', '-1', '--format=%cI', '--', row.path])).trim();
        row.updatedAt = last || null;
      }
    }
    return rows.sort((a,b) => (Date.parse(b.updatedAt)||0) - (Date.parse(a.updatedAt)||0) || a.name.localeCompare(b.name));
  }
  async readFile(relative) {
    const clean = this.safePath(relative);
    if (!clean) throw new Error('文件路径无效。');
    const parts = clean.split('/'); let current = this.directory;
    for (const part of parts) {
      current = path.join(current, part);
      if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('不能读取符号链接。');
    }
    return fs.readFile(current);
  }
  async commitChanges(changes, message, { signal, onProgress } = {}) {
    if (this.readOnly) throw new Error('只查看模式不允许修改仓库。');
    return this.serial(async () => {
      await this.syncUnlocked(signal);
      signal?.throwIfAborted();
      for (const change of changes) {
        signal?.throwIfAborted();
        const segments = String(change.path).split('/');
        if (!segments.length || segments.some(x => !x || x === '.' || x === '..' || x.toLowerCase() === '.git' || x.includes('\\'))) throw new Error('文件路径无效。');
        const target = path.join(this.directory, ...segments);
        let parent = this.directory;
        for (const segment of segments.slice(0, -1)) {
          parent = path.join(parent, segment);
          try { if ((await fs.lstat(parent)).isSymbolicLink()) throw new Error('不能修改符号链接内的文件。'); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        try { if ((await fs.lstat(target)).isSymbolicLink()) throw new Error('不能修改符号链接。'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (change.delete) await fs.rm(target, { recursive: true, force: true });
        else { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, change.bytes); }
      }
      signal?.throwIfAborted();
      await this.git(['add', '-f', '-A', '--', ...changes.map(c => c.path)], { signal });
      const status = (await this.git(['status', '--porcelain'])).trim();
      if (!status) return;
      await this.git(['-c', 'user.name=RepoDrive', '-c', 'user.email=repodrive@localhost', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', message], { signal });
      signal?.throwIfAborted();
      onProgress?.({ phase:'uploading', gitProgress:'正在推送提交' });
      await this.pushUnlocked(signal);
    });
  }
  async resetHistory() {
    if (this.readOnly) throw new Error('只查看模式不允许修改仓库。');
    return this.serial(async () => {
      await this.syncUnlocked();
      const old = (await this.git(['rev-parse', '--verify', 'HEAD'])).trim();
      const tree = (await this.git(['rev-parse', 'HEAD^{tree}'])).trim();
      const commit = (await this.git(['-c', 'user.name=RepoDrive', '-c', 'user.email=repodrive@localhost', 'commit-tree', tree, '-m', 'Reset branch history via RepoDrive'])).trim();
      await this.git(['push', `--force-with-lease=refs/heads/${this.branch}:${old}`, 'origin', `${commit}:refs/heads/${this.branch}`], { network: true });
      await this.git(['reset', '--hard', commit]);
      await fs.writeFile(path.join(this.directory, '.git', 'repodrive-synced'), commit);
      return { previousCommitSha: old, commitSha: commit };
    });
  }
  async pushUnlocked(signal) {
    if (this.readOnly) throw new Error('只查看模式不允许推送。');
    await this.git(['push', 'origin', `HEAD:refs/heads/${this.branch}`], { network: true, signal });
    const head = (await this.git(['rev-parse', 'HEAD'])).trim();
    await fs.writeFile(path.join(this.directory, '.git', 'repodrive-synced'), head);
  }
  async retryPush() { if (this.readOnly) throw new Error('只查看模式不允许推送。'); return this.serial(async () => {
    const status = await this.git(['status', '--porcelain', '-z', '--untracked-files=all']);
    if (hasPendingChanges(status)) throw new Error('本地存在尚未提交的修改，不能自动重试推送。');
    const head = (await this.git(['rev-parse', 'HEAD'])).trim();
    const prior = (await fs.readFile(path.join(this.directory, '.git', 'repodrive-synced'), 'utf8')).trim();
    if (head === prior) throw new Error('没有等待推送的提交。');
    try {
      await this.git(['fetch', '--no-tags', 'origin', `refs/heads/${this.branch}`], { network: true });
    } catch (error) {
      if (prior !== 'EMPTY') throw error;
      const refs = await this.git(['ls-remote', '--heads', 'origin', `refs/heads/${this.branch}`], { network: true });
      if (refs.trim()) throw error;
      await this.pushUnlocked();
      return;
    }
    const fetched = (await this.git(['rev-parse', 'FETCH_HEAD'])).trim();
    if (fetched !== prior) {
      try {
        await this.git(['-c', 'user.name=RepoDrive', '-c', 'user.email=repodrive@localhost', '-c', 'core.hooksPath=/dev/null', 'rebase', '--onto', fetched, ...(prior === 'EMPTY' ? ['--root'] : [prior])]);
      } catch (error) {
        await this.git(['rebase', '--abort']).catch(() => {});
        throw new Error(`无法合并远端更新，已保留本地提交：${error.message}`);
      }
    }
    await this.pushUnlocked();
  }); }
} 
module.exports = { LocalRepository };
