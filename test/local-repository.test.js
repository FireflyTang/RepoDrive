'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { LocalRepository } = require('../src/local-repository');
function git(dir, ...args) { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
test('local sync follows remote and refuses to overwrite local modifications', async t => {
 const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodrive-sync-')); t.after(() => fs.rm(tmp, { recursive: true, force: true }));
 const source = path.join(tmp, 'source'); await fs.mkdir(source); git(source, 'init', '-b', 'main'); git(source, 'config', 'user.name', 'Test'); git(source, 'config', 'user.email', 'test@example.invalid');
 await fs.writeFile(path.join(source, 'a.txt'), 'first'); git(source, 'add', '.'); git(source, 'commit', '-m', 'first');
 const checkout = path.join(tmp, 'checkout'); const local = new LocalRepository(checkout, { remote: source, branch: 'main', readOnly: true });
 await local.sync(); assert.equal(await fs.readFile(path.join(checkout, 'a.txt'), 'utf8'), 'first');
 await fs.writeFile(path.join(source, 'a.txt'), 'second'); git(source, 'commit', '-am', 'second'); await local.sync();
 assert.equal(await fs.readFile(path.join(checkout, 'a.txt'), 'utf8'), 'second');
 await fs.writeFile(path.join(checkout, 'a.txt'), 'unsynced'); await assert.rejects(local.sync(), /未同步/);
 assert.equal(await fs.readFile(path.join(checkout, 'a.txt'), 'utf8'), 'unsynced');
});
test('writes synchronize first, push the result, and read-only rejects writes', async t => {
 const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repodrive-write-')); t.after(() => fs.rm(tmp, { recursive: true, force: true }));
 const source = path.join(tmp, 'source'); await fs.mkdir(source); git(source, 'init', '-b', 'main'); git(source, 'config', 'user.name', 'Test'); git(source, 'config', 'user.email', 'test@example.invalid');
 await fs.writeFile(path.join(source, 'a'), 'one'); git(source, 'add', '.'); git(source, 'commit', '-m', 'first');
 const remote = path.join(tmp, 'remote.git'); execFileSync('git', ['clone', '--bare', source, remote], { stdio: 'ignore' });
 const repo = new LocalRepository(path.join(tmp, 'work'), { remote, branch: 'main' });
 await repo.commitChanges([{ path: 'folder/text.txt', bytes: Buffer.from('hello') }], 'add');
 assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:folder/text.txt'], { encoding: 'utf8' }), 'hello');
 const ro = new LocalRepository(path.join(tmp, 'ro'), { remote, branch: 'main', readOnly: true });
 await assert.rejects(ro.commitChanges([{ path: 'bad', bytes: Buffer.from('bad') }], 'bad'), /只查看/);
 await assert.rejects(ro.retryPush(), /只查看/);
});
test('Windows reader follows rewritten remote history and hides internal metadata', async t => {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-reader-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const source=path.join(tmp,'source');await fs.mkdir(source);git(source,'init','-b','main');git(source,'config','user.name','Test');git(source,'config','user.email','test@example.invalid');
 await fs.writeFile(path.join(source,'file.txt'),'text');await fs.mkdir(path.join(source,'.repodrive'));await fs.writeFile(path.join(source,'.repodrive','private'),'metadata');git(source,'add','.');git(source,'commit','-m','initial');
 const {LocalRepository:Reader}=require('../platform/windows/local-repository');const reader=new Reader(path.join(tmp,'reader'),{remote:source,branch:'main',readOnly:true});
 await reader.sync();assert.deepEqual((await reader.list()).map(x=>x.name),['file.txt']);assert.equal((await reader.readFile('file.txt')).toString(),'text');
 git(source,'checkout','--orphan','fresh');git(source,'rm','-rf','.');await fs.writeFile(path.join(source,'new.txt'),'new');git(source,'add','.');git(source,'commit','-m','new history');git(source,'branch','-f','main','HEAD');
 await reader.sync();assert.deepEqual((await reader.list()).map(x=>x.name),['new.txt']);assert.equal(await fs.stat(path.join(reader.directory,'file.txt')).then(()=>true,()=>false),false);
 assert.equal(typeof reader.commitChanges,'undefined');assert.equal(typeof reader.retryPush,'undefined');
});
test('failed push preserves commit until retry', async t => {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-retry-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const source=path.join(tmp,'source');await fs.mkdir(source);git(source,'init','-b','main');git(source,'config','user.name','Test');git(source,'config','user.email','test@example.invalid');await fs.writeFile(path.join(source,'a'),'one');git(source,'add','.');git(source,'commit','-m','initial');
 const remote=path.join(tmp,'remote.git');execFileSync('git',['clone','--bare',source,remote],{stdio:'ignore'});
 const hook=path.join(remote,'hooks','pre-receive');await fs.writeFile(hook,'#!/bin/sh\nexit 1\n',{mode:0o755});
 const repo=new LocalRepository(path.join(tmp,'work'),{remote,branch:'main'});
 await assert.rejects(repo.commitChanges([{path:'new',bytes:Buffer.from('unsynced')}],'new'),/Git 操作失败/);
 await assert.rejects(repo.sync(),/未推送/);assert.equal((await repo.readFile('new')).toString(),'unsynced');
 await fs.rm(hook);await repo.retryPush();await repo.sync();assert.equal(execFileSync('git',['--git-dir',remote,'show','main:new'],{encoding:'utf8'}),'unsynced');
});
test('retry incorporates remote changes while preserving a previously failed clipboard commit', async t => {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-retry-diverged-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const source=path.join(tmp,'source');await fs.mkdir(source);git(source,'init','-b','main');git(source,'config','user.name','Test');git(source,'config','user.email','test@example.invalid');await fs.writeFile(path.join(source,'a'),'one');git(source,'add','.');git(source,'commit','-m','initial');
 const remote=path.join(tmp,'remote.git');execFileSync('git',['clone','--bare',source,remote],{stdio:'ignore'});
 const hook=path.join(remote,'hooks','pre-receive');await fs.writeFile(hook,'#!/bin/sh\nexit 1\n',{mode:0o755});
 const repo=new LocalRepository(path.join(tmp,'work'),{remote,branch:'main'});
 await assert.rejects(repo.commitChanges([{path:'clipboard',bytes:Buffer.from('unsynced')}],'clipboard'),/Git 操作失败/);
 await fs.rm(hook);await fs.writeFile(path.join(source,'other'),'remote');git(source,'add','.');git(source,'commit','-m','remote');git(source,'push',remote,'main');
 await repo.retryPush();await repo.sync();
 assert.equal(execFileSync('git',['--git-dir',remote,'show','main:clipboard'],{encoding:'utf8'}),'unsynced');
 assert.equal(execFileSync('git',['--git-dir',remote,'show','main:other'],{encoding:'utf8'}),'remote');
});
test('retry can push the first commit after a failure on an empty remote', async t => {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-retry-empty-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const remote=path.join(tmp,'remote.git');execFileSync('git',['init','--bare',remote],{stdio:'ignore'});
 const hook=path.join(remote,'hooks','pre-receive');await fs.writeFile(hook,'#!/bin/sh\nexit 1\n',{mode:0o755});
 const repo=new LocalRepository(path.join(tmp,'work'),{remote,branch:'main'});
 await assert.rejects(repo.commitChanges([{path:'clipboard',bytes:Buffer.from('first')}],'first'),/Git 操作失败/);
 await fs.rm(hook);await repo.retryPush();
 assert.equal(execFileSync('git',['--git-dir',remote,'show','main:clipboard'],{encoding:'utf8'}),'first');
});
test('retry leaves the original commit intact when remote changes conflict', async t => {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-retry-conflict-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const source=path.join(tmp,'source');await fs.mkdir(source);git(source,'init','-b','main');git(source,'config','user.name','Test');git(source,'config','user.email','test@example.invalid');await fs.writeFile(path.join(source,'a'),'one');git(source,'add','.');git(source,'commit','-m','initial');
 const remote=path.join(tmp,'remote.git');execFileSync('git',['clone','--bare',source,remote],{stdio:'ignore'});
 const hook=path.join(remote,'hooks','pre-receive');await fs.writeFile(hook,'#!/bin/sh\nexit 1\n',{mode:0o755});
 const repo=new LocalRepository(path.join(tmp,'work'),{remote,branch:'main'});
 await assert.rejects(repo.commitChanges([{path:'a',bytes:Buffer.from('local')}],'local'),/Git 操作失败/);
 const before=git(repo.directory,'rev-parse','HEAD').trim();await fs.rm(hook);await fs.writeFile(path.join(source,'a'),'remote');git(source,'add','.');git(source,'commit','-m','remote');git(source,'push',remote,'main');
 await assert.rejects(repo.retryPush(),/已保留本地提交/);assert.equal(git(repo.directory,'rev-parse','HEAD').trim(),before);assert.equal((await repo.readFile('a')).toString(),'local');
});
test('empty remote can be browsed and receives its first commit', async t => {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-empty-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const remote=path.join(tmp,'empty.git');execFileSync('git',['init','--bare',remote],{stdio:'ignore'});
 const repo=new LocalRepository(path.join(tmp,'work'),{remote,branch:'main'});await repo.sync();assert.deepEqual(await repo.list(),[]);
 await repo.commitChanges([{path:'hello.txt',bytes:Buffer.from('hello')}],'first');
 assert.equal(execFileSync('git',['--git-dir',remote,'show','main:hello.txt'],{encoding:'utf8'}),'hello');
});
test('history reset preserves the current tree and produces a root commit', async t => {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-reset-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const source=path.join(tmp,'source');await fs.mkdir(source);git(source,'init','-b','main');git(source,'config','user.name','Test');git(source,'config','user.email','test@example.invalid');
 await fs.writeFile(path.join(source,'a'),'first');git(source,'add','.');git(source,'commit','-m','one');await fs.writeFile(path.join(source,'a'),'latest');git(source,'commit','-am','two');
 const remote=path.join(tmp,'remote.git');execFileSync('git',['clone','--bare',source,remote],{stdio:'ignore'});
 const repo=new LocalRepository(path.join(tmp,'work'),{remote,branch:'main'});await repo.resetHistory();
 assert.equal(execFileSync('git',['--git-dir',remote,'show','main:a'],{encoding:'utf8'}),'latest');
 assert.equal(execFileSync('git',['--git-dir',remote,'rev-list','--count','main'],{encoding:'utf8'}).trim(),'1');await repo.sync();
});

test('unchanged remote does not checkout or reset the working copy again', async t => {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-noop-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const source=path.join(tmp,'source');await fs.mkdir(source);git(source,'init','-b','main');git(source,'config','user.name','Test');git(source,'config','user.email','test@example.invalid');await fs.writeFile(path.join(source,'file'),'data');git(source,'add','.');git(source,'commit','-m','initial');
 for (const Repository of [LocalRepository,require('../platform/windows/local-repository').LocalRepository]) {
  const repo=new Repository(path.join(tmp,Repository===LocalRepository?'write':'read'),{remote:source,branch:'main'});await repo.sync();
  const calls=[];const original=repo.git.bind(repo);repo.git=async (args,options)=>{calls.push(args);return original(args,options);};await repo.sync();
  assert.equal(calls.some(args=>args[0]==='checkout'||args[0]==='reset'),false);
 }
});

test('Finder metadata does not block sync but other untracked files do', async t => {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-finder-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const source=path.join(tmp,'source');await fs.mkdir(source);git(source,'init','-b','main');git(source,'config','user.name','Test');git(source,'config','user.email','test@example.invalid');await fs.writeFile(path.join(source,'file'),'data');git(source,'add','.');git(source,'commit','-m','initial');
 for(const Repository of [LocalRepository,require('../platform/windows/local-repository').LocalRepository]){
  const repo=new Repository(path.join(tmp,Repository===LocalRepository?'write':'read'),{remote:source,branch:'main'});await repo.sync();await fs.mkdir(path.join(repo.directory,'folder'));await fs.writeFile(path.join(repo.directory,'folder','.DS_Store'),'metadata');await repo.sync();await fs.writeFile(path.join(repo.directory,'folder','other'),'data');await assert.rejects(repo.sync(),/未同步/);
 }
});

test('directory listing batches timestamps and preserves Git order on both platforms', async t => {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'repodrive-list-dates-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const source=path.join(tmp,'source');await fs.mkdir(source);git(source,'init','-b','main');git(source,'config','user.name','Test');git(source,'config','user.email','test@example.invalid');
 await fs.mkdir(path.join(source,'nested'));for(let i=0;i<30;i++)await fs.writeFile(path.join(source,`file ${i}`),'x');
 await fs.writeFile(path.join(source,'nested','line\nbreak'),'old');git(source,'add','.');
 execFileSync('git',['-C',source,'commit','-m','initial'],{stdio:'ignore',env:{...process.env,GIT_COMMITTER_DATE:'2024-01-01T00:00:00Z'}});
 await fs.writeFile(path.join(source,'nested','line\nbreak'),'new');await fs.writeFile(path.join(source,'file 1'),'new');git(source,'add','.');
 execFileSync('git',['-C',source,'commit','-m','update'],{stdio:'ignore',env:{...process.env,GIT_COMMITTER_DATE:'2025-01-01T00:00:00Z'}});
 for(const Repository of [LocalRepository,require('../platform/windows/local-repository').LocalRepository]) {
  const repo=new Repository(path.join(tmp,Repository===LocalRepository?'mac':'windows'),{remote:source,branch:'main'});await repo.sync();
  const calls=[];const original=repo.git.bind(repo);repo.git=async (args,options)=>{calls.push(args);return original(args,options);};
  for(const directory of ['', 'nested']) {
   const items=await repo.list(directory);
   for(const item of items) assert.equal(item.updatedAt,git(repo.directory,'log','-1','--format=%cI','--',item.path).trim());
  }
  assert.equal(calls.filter(args=>args[0]==='log'&&args[1]==='-1').length,0);
 }
});
