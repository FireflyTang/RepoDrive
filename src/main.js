'use strict';

const { app, BrowserWindow, clipboard, nativeImage, dialog, ipcMain, session, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const settings = require('./settings-store');
const { GitHubService } = require('./github-service');
const { LocalRepository } = require('./local-repository');
const crypto = require('node:crypto');
const { localGitHubToken } = require('./local-gh-auth');
const { canUpload, assertUploadAllowed, assertCredentialPolicy } = require('./platform-policy');
const { normalizeRepoPath, parseRepository, validateBranch, validateProxy } = require('./validation');

let mainWindow;
let runtimeConfig = null;
let activeUpload = null;

async function withUpload(operation) {
  if (activeUpload) throw new Error('已有上传正在进行，请等待完成或先停止上传。');
  const controller = new AbortController();
  activeUpload = controller;
  try {
    return await operation(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) {
      const canceled = new Error('已停止上传。若停止时 GitHub 正在确认提交，结果可能已生效，请刷新目录确认。');
      canceled.code = 'UPLOAD_CANCELED';
      throw canceled;
    }
    throw error;
  } finally {
    activeUpload = null;
  }
}

function uploadProgress(value) {
  mainWindow?.webContents.send('transfer:progress', { kind: 'upload', ...value });
}

function resolvedConfig() {
  const stored = settings.getPublic();
  if (!runtimeConfig) {
    const parsed = stored.repository ? parseRepository(stored.repository) : { owner: '', repo: '' };
    runtimeConfig = { ...stored, ...parsed, token: settings.getToken() || localGitHubToken() };
  }
  return runtimeConfig;
}

const api = new GitHubService(resolvedConfig);
let localInstance; let localKey;
function localRepo() {
  const c = resolvedConfig();
  const key = `${c.owner}/${c.repo}:${c.branch}`;
  if (!localInstance || localKey !== key) {
    const id = crypto.createHash('sha256').update(key).digest('hex');
    localInstance = new LocalRepository(path.join(app.getPath('userData'), 'repositories', id), { remote: `https://github.com/${c.owner}/${c.repo}.git`, branch: c.branch, token: c.token, proxy: c.proxy });
    localKey = key;
  } else { localInstance.token = c.token; localInstance.proxy = c.proxy; }
  return localInstance;
}
const github = {
  validateRepository: () => api.validateRepository(),
  list: (p) => localRepo().list(p),
  listRecent: (p) => localRepo().list(p),
  downloadFile: (p) => localRepo().readFile(p),
  uploadFile: (p, bytes, message) => localRepo().commitChanges([{ path: p, bytes }], message),
  deleteFile: (p, _sha, message) => localRepo().commitChanges([{ path: p, delete: true }], message),
  commitChanges: (changes, message, onProgress, options = {}) => localRepo().commitChanges(changes, message, { ...options, onProgress })
};

async function validateRepositoryAccess() {
  const repo = await github.validateRepository();
  assertCredentialPolicy(repo.permissions);
  return repo;
}

async function applyProxy(proxy) {
  await session.defaultSession.setProxy(proxy ? { proxyRules: proxy } : { mode: 'system' });
  await session.defaultSession.closeAllConnections();
}

function scopedPath(current = '', name = '') {
  const root = normalizeRepoPath(resolvedConfig().rootPath);
  return [root, normalizeRepoPath(current), normalizeRepoPath(name)].filter(Boolean).join('/');
}

async function downloadTree(repoPath, destination) {
  const items = await github.list(repoPath);
  await fs.mkdir(destination, { recursive: true });
  for (const item of items) {
    const target = path.join(destination, item.name);
    if (item.type === 'dir') await downloadTree(item.path, target);
    else {
      mainWindow?.webContents.send('transfer:progress', { kind: 'download', current: item.path });
      await fs.writeFile(target, await github.downloadFile(item.path));
    }
  }
}

async function deleteTree(repoPath) {
  const items = await github.list(repoPath);
  let deleted = 0;
  for (const item of items) {
    if (item.type === 'dir') deleted += await deleteTree(item.path);
    else {
      mainWindow?.webContents.send('transfer:progress', { kind: 'delete', current: item.path });
      await github.deleteFile(item.path, item.sha);
      deleted += 1;
    }
  }
  return deleted;
}

async function collectRemoteFiles(repoPath, result = []) {
  const items = await github.list(repoPath);
  for (const item of items) {
    if (item.type === 'dir') await collectRemoteFiles(item.path, result);
    else result.push(item);
  }
  return result;
}

async function assertRemotePathMissing(repoPath) {
  try { await localRepo().git(['cat-file', '-e', `HEAD:${repoPath}`]); }
  catch { return; }
  throw new Error('同一目录下已经存在这个名称，请换一个名称。');
}

function validateItemName(value) {
  const name = String(value || '').trim();
  if (!name) throw new Error('名称不能为空。');
  if (name === '.' || name === '..' || /[\\/]/.test(name)) throw new Error('名称不能包含斜杠，也不能是 . 或 ..。');
  if (Buffer.byteLength(name, 'utf8') > 255) throw new Error('名称过长，请控制在 255 字节以内。');
  return name;
}

async function renameRemoteItem(item, newName) {
  const cleanName = validateItemName(newName);
  if (cleanName === item.name) return { renamed: false, path: item.path, files: 0 };
  const parent = normalizeRepoPath(item.path).split('/').slice(0, -1).join('/');
  const oldPath = scopedPath('', item.path);
  const newUiPath = [parent, cleanName].filter(Boolean).join('/');
  const newPath = scopedPath('', newUiPath);
  await assertRemotePathMissing(newPath);

  const files = item.type === 'dir' ? await collectRemoteFiles(oldPath) : [{ path: oldPath, sha: item.sha }];
  if (!files.length) throw new Error('GitHub 不保存空目录，无法重命名这个目录。');

  const changes = [];
  for (const file of files) {
    const suffix = item.type === 'dir' ? file.path.slice(oldPath.length).replace(/^\//, '') : '';
    const destination = [newPath, suffix].filter(Boolean).join('/');
    changes.push({ path: destination, bytes: await github.downloadFile(file.path) }, { path: file.path, delete: true });
  }
  await github.commitChanges(changes, `Rename ${oldPath} to ${newPath} via RepoDrive`);
  return { renamed: true, path: newUiPath, files: files.length };
}

async function collectLocalFiles(root, current = root, result = [], signal) {
  signal?.throwIfAborted();
  for (const entry of await fs.readdir(current, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (entry.name === '.git') continue;
    const localPath = path.join(current, entry.name);
    if (entry.isDirectory()) await collectLocalFiles(root, localPath, result, signal);
    else if (entry.isFile()) result.push({ localPath, relativePath: path.relative(root, localPath).split(path.sep).join('/') });
  }
  return result;
}

async function uploadLocalFiles(files, current, prefix = '', message = '', signal) {
  signal?.throwIfAborted();
  const changes = [];
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    signal?.throwIfAborted();
    const stat = await fs.stat(file.localPath);
    if (stat.size > 100 * 1024 * 1024) throw new Error(`${file.relativePath} 超过 GitHub 单文件 100 MB 限制。`);
    const relative = [prefix, file.relativePath].filter(Boolean).join('/');
    uploadProgress({ phase: 'preparing', current: relative, completed: index, total: files.length });
    changes.push({ path: scopedPath(current, relative), bytes: await fs.readFile(file.localPath, { signal }) });
  }
  await github.commitChanges(changes, message || `Upload ${files.length} item${files.length === 1 ? '' : 's'} via RepoDrive`, (progress) => {
    mainWindow?.webContents.send('transfer:progress', { kind: 'upload', ...progress });
  }, { signal });
  return files.map((file) => [prefix, file.relativePath].filter(Boolean).join('/'));
}

async function uploadDroppedPaths(localPaths, signal) {
  assertUploadAllowed();
  if (!resolvedConfig().token) throw new Error('上传需要 GitHub Token，请先在连接设置中填写。');
  const rawPaths = (localPaths || []).filter((value) => typeof value === 'string' && value.trim());
  if (rawPaths.some((value) => !path.isAbsolute(value))) throw new Error('拖放路径无效。');
  const paths = [...new Set(rawPaths.map((value) => path.resolve(value)))];
  if (!paths.length) throw new Error('没有识别到可上传的文件或目录。');
  const files = [];
  uploadProgress({ phase: 'preparing', current: '正在扫描拖入的文件和目录…' });
  for (const localPath of paths) {
    signal?.throwIfAborted();
    const stat = await fs.stat(localPath);
    if (stat.isDirectory()) {
      const nested = await collectLocalFiles(localPath, localPath, [], signal);
      files.push(...nested.map((file) => ({ ...file, relativePath: [path.basename(localPath), file.relativePath].join('/') })));
    } else if (stat.isFile()) files.push({ localPath, relativePath: path.basename(localPath) });
  }
  if (!files.length) throw new Error('拖入的目录没有可上传文件；GitHub 不保存空目录。');
  if (files.length > 1000) throw new Error('单次拖放最多上传 1000 个文件，请拆分后重试。');
  return { canceled: false, uploaded: await uploadLocalFiles(files, '', '', '', signal), destination: '/' };
}

function clipboardFileName(extension) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\.(\d{3})Z$/, '-$1');
  return `clipboard-${stamp}.${extension}`;
}

async function uploadClipboard(current, signal) {
  signal?.throwIfAborted();
  assertUploadAllowed();
  if (!resolvedConfig().token) throw new Error('上传需要 GitHub 写权限。请先运行 gh auth login，或在连接设置中填写 Token。');
  const image = clipboard.readImage();
  if (!image.isEmpty()) { const id = crypto.randomUUID(); const entry = { id, kind:'image', createdAt:new Date().toISOString() }; await localRepo().commitChanges([{path:`.repodrive/clipboard/clip-${id}.png`,bytes:image.toPNG()},{path:`.repodrive/clipboard/clip-${id}.json`,bytes:Buffer.from(JSON.stringify(entry))}], 'Add clipboard image via RepoDrive', { signal, onProgress: uploadProgress }); return { kind:'图片', name:'剪贴板图片' }; }
  const value = clipboard.readText();
  if (Buffer.byteLength(value, 'utf8') > 512 * 1024) throw new Error('剪贴板文字不能超过 512 KB。');
  if (!value) throw new Error('剪贴板中没有文字。');
  const id = crypto.randomUUID();
  const entry = { id, text: value, createdAt: new Date().toISOString() };
  await localRepo().commitChanges([{ path: `.repodrive/clipboard/clip-${id}.json`, bytes: Buffer.from(JSON.stringify(entry), 'utf8') }], 'Add clipboard text via RepoDrive', { signal, onProgress: uploadProgress });
  return { kind: '文字', name: '剪贴板文字' };
}

async function listClipboard() {
  const folder = path.join(localRepo().directory, '.repodrive', 'clipboard');
  let names; try { names = await fs.readdir(folder); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const items = [];
  for (const name of names) {
    if (!/^clip-[0-9a-f-]{36}\.json$/i.test(name)) continue;
    try { const bytes = await localRepo().readFile(`.repodrive/clipboard/${name}`); if (bytes.length > 1024 * 1024) continue; const item = JSON.parse(bytes.toString('utf8')); if (name === `clip-${item.id}.json` && (typeof item.text === 'string' || item.kind === 'image') && Number.isFinite(Date.parse(item.createdAt))) items.push(item); } catch { /* skip invalid entries */ }
  }
  return items.sort((a,b) => Date.parse(b.createdAt)-Date.parse(a.createdAt));
}

function collapseSelectedItems(items) {
  const sorted = [...items].sort((a, b) => a.path.split('/').length - b.path.split('/').length);
  return sorted.filter((item, index) => !sorted.some((parent, parentIndex) => parentIndex < index && item.path.startsWith(`${parent.path}/`)));
}

async function collectDeleteChanges(items) {
  const paths = new Set();
  for (const item of collapseSelectedItems(items)) {
    const target = scopedPath('', item.path);
    if (item.type === 'dir') for (const file of await collectRemoteFiles(target)) paths.add(file.path);
    else paths.add(target);
  }
  return [...paths].map((filePath) => ({ path: filePath, delete: true }));
}

function registerIpc() {
  ipcMain.handle('app:info', () => ({ platform: process.platform, canUpload: canUpload(), version: app.getVersion() }));
  ipcMain.handle('settings:get', () => settings.getPublic());
  ipcMain.handle('settings:save', async (_event, form) => {
    if (activeUpload) throw new Error('正在上传，请先等待完成或停止上传再修改连接设置。');
    const previous = { ...resolvedConfig() };
    const parsed = parseRepository(form.repository);
    const clean = {
      repository: `${parsed.owner}/${parsed.repo}`,
      branch: validateBranch(form.branch),
      rootPath: normalizeRepoPath(form.rootPath),
      proxy: validateProxy(form.proxy),
      token: String(form.token || '').trim(),
      clearToken: Boolean(form.clearToken)
    };
    runtimeConfig = { ...clean, ...parsed, token: clean.token || (clean.clearToken ? localGitHubToken() : settings.getToken() || localGitHubToken()) };
    try {
      await applyProxy(clean.proxy);
      const repo = await validateRepositoryAccess();
      await localRepo().sync();
      const saved = settings.save(clean);
      runtimeConfig = { ...saved, ...parsed, token: runtimeConfig.token };
      return { settings: saved, repo };
    } catch (error) {
      runtimeConfig = previous;
      await applyProxy(previous.proxy).catch(() => {});
      throw error;
    }
  });
  ipcMain.handle('repo:connect', async () => {
    const c = resolvedConfig();
    if (!c.owner || !c.repo) throw new Error('请先配置代码仓。');
    await applyProxy(c.proxy);
    const result = await validateRepositoryAccess();
    await localRepo().sync();
    return result;
  });
  ipcMain.handle('clipboard:list', () => listClipboard());
  ipcMain.handle('clipboard:preview', async (_event, id, full = false) => { const item = (await listClipboard()).find(x => x.id === id && x.kind === 'image'); if (!item) throw new Error('找不到图片。'); const image = nativeImage.createFromBuffer(await localRepo().readFile(`.repodrive/clipboard/clip-${id}.png`)); if (image.isEmpty()) throw new Error('图片无法读取。'); const size = image.getSize(); return (full ? image : image.resize({ width: Math.min(480, size.width) })).toDataURL(); });
  ipcMain.handle('clipboard:showImage', async (_event, id) => { const item = (await listClipboard()).find(x => x.id === id && x.kind === 'image'); if (!item) throw new Error('找不到图片。'); const relative = `.repodrive/clipboard/clip-${id}.png`; await localRepo().readFile(relative); shell.showItemInFolder(path.join(localRepo().directory, ...relative.split('/'))); });
  ipcMain.handle('clipboard:copy', async (_event, id) => { const item = (await listClipboard()).find(x => x.id === id); if (!item) throw new Error('找不到这条文字。'); if (item.kind === 'image') { const image = nativeImage.createFromBuffer(await localRepo().readFile(`.repodrive/clipboard/clip-${id}.png`)); if (image.isEmpty()) throw new Error('图片无法读取。'); clipboard.writeImage(image); } else clipboard.writeText(item.text); });
  ipcMain.handle('clipboard:delete', async (_event, id) => { if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('内容编号无效。'); const item = (await listClipboard()).find(x => x.id === id); if (!item) throw new Error('找不到这条内容。'); const confirmation = await dialog.showMessageBox(mainWindow, { type: 'warning', buttons: ['取消','删除'], defaultId: 0, cancelId: 0, message: '删除这条剪贴板内容？' }); if (confirmation.response !== 1) return { canceled: true }; await localRepo().commitChanges([{path: `.repodrive/clipboard/clip-${id}.json`, delete:true}, ...(item.kind === 'image' ? [{path:`.repodrive/clipboard/clip-${id}.png`, delete:true}] : [])], 'Delete clipboard item via RepoDrive'); return {canceled:false}; });
  ipcMain.handle('repo:sync', () => localRepo().sync());
  ipcMain.handle('repo:retryPush', () => localRepo().retryPush());
  ipcMain.handle('repo:list', (_event, current) => github.listRecent(scopedPath(current)));
  ipcMain.handle('repo:copyText', async (_event, item) => {
    if (item.type !== 'file' || !/\.txt$/i.test(item.path) || item.size > 1024 * 1024) throw new Error('只能复制不超过 1 MB 的文本文件。');
    const bytes = await github.downloadFile(scopedPath('', item.path));
    if (bytes.length > 1024 * 1024) throw new Error('文本超过 1 MB，无法复制。');
    clipboard.writeText(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  });
  ipcMain.handle('repo:download', async (_event, item) => {
    const repoPath = scopedPath('', item.path);
    if (item.type === 'dir') {
      const result = await dialog.showOpenDialog(mainWindow, { title: '选择下载位置', properties: ['openDirectory', 'createDirectory'] });
      if (result.canceled) return { canceled: true };
      const target = path.join(result.filePaths[0], item.name);
      await downloadTree(repoPath, target);
      shell.showItemInFolder(target);
      return { path: target };
    }
    const result = await dialog.showSaveDialog(mainWindow, { title: '保存文件', defaultPath: item.name });
    if (result.canceled || !result.filePath) return { canceled: true };
    await fs.writeFile(result.filePath, await github.downloadFile(repoPath));
    shell.showItemInFolder(result.filePath);
    return { path: result.filePath };
  });
  ipcMain.handle('repo:delete', async (_event, item) => {
    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['取消', '删除'],
      defaultId: 0,
      cancelId: 0,
      title: '确认删除',
      message: `确定要删除“${item.name}”吗？`,
      detail: item.type === 'dir' ? '目录中的所有文件都会从 GitHub 仓库删除，并合并为一个提交。此操作无法在客户端内撤销。' : '文件会从 GitHub 仓库删除并产生一个提交。此操作无法在客户端内撤销。'
    });
    if (confirmation.response !== 1) return { canceled: true, deleted: 0 };
    if (!resolvedConfig().token) throw new Error('删除需要有写权限的 GitHub Token，请先在连接设置中填写。');
    const changes = await collectDeleteChanges([{ ...item, path: item.path }]);
    if (!changes.length) throw new Error('所选目录中没有可删除的文件。');
    await github.commitChanges(changes, `Delete ${item.path} via RepoDrive`, (progress) => mainWindow?.webContents.send('transfer:progress', { kind: 'delete', ...progress }));
    return { canceled: false, deleted: changes.length };
  });
  ipcMain.handle('repo:deleteBatch', async (_event, items) => {
    assertUploadAllowed();
    if (!resolvedConfig().token) throw new Error('批量删除需要 GitHub 写权限。');
    if (!Array.isArray(items) || !items.length || items.length > 1000) throw new Error('请选择 1 到 1000 个项目。');
    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: 'warning', buttons: ['取消', '批量删除'], defaultId: 0, cancelId: 0,
      title: '确认批量删除', message: `确定要删除选中的 ${items.length} 个项目吗？`,
      detail: '目录中的文件也会被删除。所有删除会合并为一个 GitHub 提交，客户端内无法撤销。'
    });
    if (confirmation.response !== 1) return { canceled: true, deleted: 0 };
    const changes = await collectDeleteChanges(items);
    if (!changes.length) throw new Error('所选项目中没有可删除的文件。');
    await github.commitChanges(changes, `Delete ${items.length} selected items via RepoDrive`, (progress) => mainWindow?.webContents.send('transfer:progress', { kind: 'delete', ...progress }));
    return { canceled: false, deleted: changes.length };
  });
  ipcMain.handle('repo:rename', async (_event, item, newName) => {
    assertUploadAllowed();
    if (!resolvedConfig().token) throw new Error('重命名需要有写权限的 GitHub Token，请先在连接设置中填写。');
    return renameRemoteItem(item, newName);
  });
  ipcMain.handle('repo:uploadFiles', (_event, current) => withUpload(async (signal) => {
    assertUploadAllowed();
    const result = await dialog.showOpenDialog(mainWindow, { title: '选择要上传的文件', properties: ['openFile', 'multiSelections'] });
    if (result.canceled) return { canceled: true, uploaded: [] };
    if (!resolvedConfig().token) throw new Error('上传需要 GitHub Token，请先在连接设置中填写。');
    const files = result.filePaths.map((localPath) => ({ localPath, relativePath: path.basename(localPath) }));
    const uploaded = await uploadLocalFiles(files, current, '', '', signal);
    return { canceled: false, uploaded };
  }));
  ipcMain.handle('repo:uploadDirectory', (_event, current) => withUpload(async (signal) => {
    assertUploadAllowed();
    const result = await dialog.showOpenDialog(mainWindow, { title: '选择要上传的目录', properties: ['openDirectory'] });
    if (result.canceled) return { canceled: true, uploaded: [] };
    if (!resolvedConfig().token) throw new Error('上传需要 GitHub Token，请先在连接设置中填写。');
    const root = result.filePaths[0];
    uploadProgress({ phase: 'preparing', current: '正在扫描目录…' });
    const files = await collectLocalFiles(root, root, [], signal);
    if (!files.length) throw new Error('所选目录没有可上传的文件；GitHub 不保存空目录。');
    if (files.length > 1000) throw new Error('单次目录上传最多 1000 个文件，请拆分后重试。');
    const uploaded = await uploadLocalFiles(files, current, path.basename(root), '', signal);
    return { canceled: false, uploaded, directory: path.basename(root) };
  }));
  ipcMain.handle('repo:uploadDropped', (_event, localPaths) => withUpload((signal) => uploadDroppedPaths(localPaths, signal)));
  ipcMain.handle('repo:uploadClipboard', (_event, current) => withUpload((signal) => uploadClipboard(current, signal)));
  ipcMain.handle('repo:cancelUpload', () => {
    assertUploadAllowed();
    if (!activeUpload) return { stopping: false };
    activeUpload.abort();
    return { stopping: true };
  });
  for (const [channel, reset] of [['repo:clearFiles', false], ['repo:clearHistory', true]]) {
    ipcMain.handle(channel, async (_event, confirmationName) => {
      const config = { ...resolvedConfig() };
      if (confirmationName !== `${config.owner}/${config.repo}`) throw new Error('请输入已保存的完整代码仓名称以确认。');
      const result = await dialog.showMessageBox(mainWindow, { type:'warning', buttons:['取消', reset ? '清除历史' : '清空全部文件'], defaultId:0, cancelId:0, title:'最后确认', message:`${config.owner}/${config.repo} · ${config.branch}`, detail:reset ? '保留文件并重写整个分支历史。' : `删除 ${config.rootPath || '整个分支'} 中全部文件，保留旧历史。` });
      if (result.response !== 1) return { canceled:true };
      const current = resolvedConfig();
      if (['owner','repo','branch','rootPath'].some(key => current[key] !== config[key])) throw new Error('连接设置已变化，请重新确认。');
      if (reset) return { canceled:false, ...await localRepo().resetHistory() };
      await localRepo().sync();
      const paths = (await localRepo().git(['ls-files', '-z', '--', ...(config.rootPath ? [config.rootPath] : [])])).split('\0').filter(Boolean);
      if (!paths.length) return { canceled:false, unchanged:true };
      await localRepo().commitChanges(paths.map(p => ({path:p, delete:true})), 'Clear file drive via RepoDrive');
      return { canceled:false, unchanged:false };
    });
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320, height: 860, minWidth: 900, minHeight: 600,
    // Keep the native title bar so window dragging works without HTML drag regions.
    titleBarStyle: 'default',
    backgroundColor: '#f5f7fb',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(async () => {
  registerIpc();
  const c = resolvedConfig();
  try { await applyProxy(c.proxy); } catch { /* surfaced when connecting */ }
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { activeUpload?.abort(); });
