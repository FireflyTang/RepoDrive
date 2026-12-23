'use strict';

const { app, BrowserWindow, clipboard, nativeImage, dialog, ipcMain, session, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const settings = require('./settings-store');
const { GitHubReadService } = require('./github-read-service');
const { LocalRepository } = require('./local-repository');
const crypto = require('node:crypto');
const { normalizeRepoPath, parseRepository, validateBranch, validateProxy } = require('./validation');

let window; let runtime;
function config(){if(!runtime){const saved=settings.publicSettings();const parsed=saved.repository?parseRepository(saved.repository):{owner:'',repo:''};runtime={...saved,...parsed,token:settings.token()};}return runtime;}
const api=new GitHubReadService(config);
let localInstance;let localKey;
function localRepo(){const c=config();const key=`${c.owner}/${c.repo}:${c.branch}`;if(!localInstance||localKey!==key){const id=crypto.createHash('sha256').update(key).digest('hex');localInstance=new LocalRepository(path.join(app.getPath('userData'),'repositories',id),{remote:`https://github.com/${c.owner}/${c.repo}.git`,branch:c.branch,token:c.token,proxy:c.proxy,readOnly:true});localKey=key;}else{localInstance.token=c.token;localInstance.proxy=c.proxy;}return localInstance;}
const github={validateRepository:()=>api.validateRepository(),list:(p)=>localRepo().list(p),listRecent:(p)=>localRepo().list(p),readFile:(p)=>localRepo().readFile(p)};
async function applyProxy(proxy){await session.defaultSession.setProxy(proxy?{proxyRules:proxy}:{mode:'direct'});await session.defaultSession.closeAllConnections();}
function scoped(remotePath=''){return[normalizeRepoPath(config().rootPath),normalizeRepoPath(remotePath)].filter(Boolean).join('/');}
async function downloadTree(remotePath,destination){const items=await github.list(remotePath);await fs.mkdir(destination,{recursive:true});for(const item of items){const target=path.join(destination,item.name);if(item.type==='dir')await downloadTree(item.path,target);else{window?.webContents.send('download:progress',{current:item.path});await fs.writeFile(target,await github.readFile(item.path));}}}
async function listClipboard(){const folder=path.join(localRepo().directory,'.repodrive','clipboard');let names;try{names=await fs.readdir(folder);}catch(e){if(e.code==='ENOENT')return [];throw e;}const items=[];for(const name of names){if(!/^clip-[0-9a-f-]{36}\.json$/i.test(name))continue;try{const bytes=await localRepo().readFile(`.repodrive/clipboard/${name}`);if(bytes.length>1024*1024)continue;const item=JSON.parse(bytes.toString('utf8'));if(name===`clip-${item.id}.json`&&(typeof item.text==='string'||item.kind==='image')&&Number.isFinite(Date.parse(item.createdAt)))items.push(item);}catch{}}return items.sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt));}
function register(){
  ipcMain.handle('settings:get',()=>settings.publicSettings());
  ipcMain.handle('settings:save',async(_event,form)=>{const previous={...config()};const parsed=parseRepository(form.repository);const candidate={repository:`${parsed.owner}/${parsed.repo}`,branch:validateBranch(form.branch),rootPath:normalizeRepoPath(form.rootPath),proxy:validateProxy(form.proxy),token:String(form.token||'').trim()||(form.clearToken?'':settings.token()),clearToken:Boolean(form.clearToken),...parsed};runtime=candidate;try{await applyProxy(candidate.proxy);const repo=await github.validateRepository();await localRepo().sync();const stored=settings.save(candidate);runtime={...stored,...parsed,token:candidate.token};return{settings:stored,repo};}catch(error){runtime=previous;await applyProxy(previous.proxy).catch(()=>{});throw error;}});
  ipcMain.handle('repo:connect',async()=>{const c=config();if(!c.owner||!c.repo)throw new Error('请先配置代码仓。');await applyProxy(c.proxy);const repo=await github.validateRepository();await localRepo().sync();return repo;});
  ipcMain.handle('clipboard:list',()=>listClipboard());
  ipcMain.handle('clipboard:preview', async (_event, id, full = false) => { const item = (await listClipboard()).find(x => x.id === id && x.kind === 'image'); if (!item) throw new Error('找不到图片。'); const image = nativeImage.createFromBuffer(await localRepo().readFile(`.repodrive/clipboard/clip-${id}.png`)); if (image.isEmpty()) throw new Error('图片无法读取。'); const size = image.getSize(); return (full ? image : image.resize({ width: Math.min(480, size.width) })).toDataURL(); });
  ipcMain.handle('clipboard:showImage', async (_event, id) => { const item = (await listClipboard()).find(x => x.id === id && x.kind === 'image'); if (!item) throw new Error('找不到图片。'); const relative = `.repodrive/clipboard/clip-${id}.png`; await localRepo().readFile(relative); shell.showItemInFolder(path.join(localRepo().directory, ...relative.split('/'))); });
  ipcMain.handle('clipboard:copy',async(_event,id)=>{const item=(await listClipboard()).find(x=>x.id===id);if(!item)throw new Error('找不到这条文字。');if(item.kind==='image'){const image=nativeImage.createFromBuffer(await localRepo().readFile(`.repodrive/clipboard/clip-${id}.png`));if(image.isEmpty())throw new Error('图片无法读取。');clipboard.writeImage(image);}else clipboard.writeText(item.text);});
  ipcMain.handle('repo:sync',()=>localRepo().sync());
  ipcMain.handle('repo:list',(_event,remotePath)=>github.listRecent(scoped(remotePath)));
  ipcMain.handle('repo:copyText',async(_event,item)=>{if(item.type!=='file'||!/\.txt$/i.test(item.path)||item.size>1024*1024)throw new Error('只能复制不超过 1 MB 的文本文件。');const bytes=await github.readFile(scoped(item.path));if(bytes.length>1024*1024)throw new Error('文本超过 1 MB，无法复制。');clipboard.writeText(new TextDecoder('utf-8',{fatal:true}).decode(bytes));});
  ipcMain.handle('repo:download',async(_event,item)=>{const remotePath=scoped(item.path);if(item.type==='dir'){const result=await dialog.showOpenDialog(window,{title:'选择下载位置',properties:['openDirectory','createDirectory']});if(result.canceled)return{canceled:true};const target=path.join(result.filePaths[0],item.name);await downloadTree(remotePath,target);shell.showItemInFolder(target);return{path:target};}const result=await dialog.showSaveDialog(window,{title:'保存文件',defaultPath:item.name});if(result.canceled||!result.filePath)return{canceled:true};await fs.writeFile(result.filePath,await github.readFile(remotePath));shell.showItemInFolder(result.filePath);return{path:result.filePath};});

}
function createWindow(){window=new BrowserWindow({width:1280,height:840,minWidth:860,minHeight:560,backgroundColor:'#f4f6fa',webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true}});window.loadFile(path.join(__dirname,'renderer','index.html'));}
app.whenReady().then(async()=>{register();try{await applyProxy(config().proxy);}catch{}createWindow();app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)createWindow();});});
app.on('window-all-closed',()=>app.quit());
