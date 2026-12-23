'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');

function harness(root, windows) {
  const handlers = new Map(); const actions = []; let currentImage = true;
  const image = { isEmpty: () => !currentImage, toPNG: () => Buffer.from('fixture-image'), getSize: () => ({width: 800, height: 600}), resize: () => ({toDataURL: () => 'data:image/png;base64,dGh1bWI='}), toDataURL: () => 'data:image/png;base64,ZnVsbA==' };
  class FakeRepository {
    constructor(directory) { this.directory = directory; }
    async readFile(p) { return fs.readFile(path.join(this.directory, p)); }
    async commitChanges(changes) { actions.push('commit'); for (const c of changes) { const target=path.join(this.directory,c.path); if(c.delete) await fs.rm(target,{force:true}); else { await fs.mkdir(path.dirname(target),{recursive:true}); await fs.writeFile(target,c.bytes); } } }
  }
  const settings = windows ? {publicSettings:()=>({repository:'o/r',branch:'main',rootPath:'',proxy:''}),token:()=> 'token'} : {getPublic:()=>({repository:'o/r',branch:'main',rootPath:'',proxy:''}),getToken:()=> 'token'};
  const electron = { app:{getPath:()=>root,whenReady:()=>({then(){}}),on(){}}, BrowserWindow:class{}, dialog:{showMessageBox:async()=>({response:1})}, ipcMain:{handle:(name,fn)=>handlers.set(name,fn)}, session:{}, shell:{showItemInFolder:p=>actions.push(['show',p])}, nativeImage:{createFromBuffer:()=>image}, clipboard:{readImage:()=>image,readText:()=> 'hello',writeImage:()=>actions.push('image'),writeText:t=>actions.push(['text',t])} };
  const base=path.join(__dirname,'..',windows?'platform/windows':'src');
  const source=require('node:fs').readFileSync(path.join(base,'main.js'),'utf8');
  const context={Buffer,AbortController,TextDecoder,process:{platform:'darwin'},__dirname:base,require(name){if(name==='electron')return electron;if(name==='./local-repository')return {LocalRepository:FakeRepository};if(name==='./settings-store')return settings;if(name==='./github-service')return {GitHubService:class{}};if(name==='./github-read-service')return {GitHubReadService:class{}};if(name==='./local-gh-auth')return {localGitHubToken:()=>''};if(name.startsWith('./'))return require(path.join(base,name));return require(name);}};
  vm.runInNewContext(source+`\n${windows?'register()':'registerIpc()'};`,context);
  return {handlers,actions,setImage:v=>{currentImage=v;}};
}

test('image clipboard stores metadata and binary, previews, copies and reveals on both clients',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-image-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const mac=harness(root,false);const created=await mac.handlers.get('repo:uploadClipboard')(null,'');assert.equal(created.kind,'图片');
 const list=await mac.handlers.get('clipboard:list')();assert.equal(list.length,1);assert.equal(list[0].kind,'image');const id=list[0].id;
 const win=harness(root,true);const winList=await win.handlers.get('clipboard:list')();assert.equal(winList[0].id,id);
 for(const h of [mac,win]){assert.equal(await h.handlers.get('clipboard:preview')(null,id),'data:image/png;base64,dGh1bWI=');assert.equal(await h.handlers.get('clipboard:preview')(null,id,true),'data:image/png;base64,ZnVsbA==');await h.handlers.get('clipboard:copy')(null,id);await h.handlers.get('clipboard:showImage')(null,id);assert.ok(h.actions.includes('image'));assert.ok(h.actions.some(a=>Array.isArray(a)&&a[0]==='show'&&a[1].endsWith(`clip-${id}.png`)));}
 assert.equal(win.handlers.has('clipboard:delete'),false);assert.equal(win.actions.includes('commit'),false);
 await mac.handlers.get('clipboard:delete')(null,id);assert.equal((await mac.handlers.get('clipboard:list')()).length,0);
});
