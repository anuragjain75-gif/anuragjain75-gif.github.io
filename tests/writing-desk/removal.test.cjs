'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),vm=require('node:vm');
const project=path.resolve(__dirname,'../..');
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'lilamaya-removal-tests-'));
process.env.XDG_STATE_HOME=scratch;
const base='../../scripts/publishing/';
const {GitHubProvider}=require(base+'github-provider.cjs');
const {MockRemote}=require(base+'engine/mock-remote.cjs');
const {mockRemote,readRemote}=require(base+'engine/mock-git.cjs');
const {hash}=require(base+'engine/editor-publish.cjs');
const {Engine}=require(base+'engine/transaction-engine.cjs');
const foundation=require(base+'desk-foundation.cjs');
const {createRemovalService,draftVersion}=require(base+'removal-service.cjs');
const {createDeleteService}=require('../../scripts/editor-delete.js');
const profiles=require(base+'profiles.cjs');
const api=fs.readFileSync(path.join(project,'scripts/editor-api.js'),'utf8');
const lockedFiles=require(base+'foundation-lock.json').files;
const target={owner:'anuragjain75-gif',repo:'fixture',branch:'main'};
const roots=['assets','layouts'];
const common=Object.fromEntries(Object.keys(lockedFiles).map(p=>[p,fs.readFileSync(path.join(project,p))]));
for(const root of roots)for(const e of fs.readdirSync(path.join(project,root),{withFileTypes:true,recursive:true})){
 if(!e.isFile())continue;
 const name=path.join(e.parentPath,e.name),p=path.relative(project,name);
 if(!p.endsWith('jsconfig.json')&&!p.includes('.backup-'))common[p]=fs.readFileSync(name);
}
const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==','base64');
const types=Object.keys(profiles.TYPES);
const source=(type,extra='',body='Synthetic body.\n')=>Buffer.from('---\ntitle: Synthetic '+type+'\ndate: "2020-01-01"\ndraft: false\n'+(type==='paintings'?'artist: Fixture\nyear: 1920\nhero: false\n':'')+extra+'---\n\n'+body);
const name=(type,slug='synthetic')=>'content/'+type+'/'+slug+'/index.md';
const card=(type)=>'static/images/social/'+type+'/synthetic.png';
function put(root,p,bytes){const f=path.join(root,p);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,bytes);}
function fixture(type,{managed=false,additional={},localSource,move}={}){
 const workspace=fs.mkdtempSync(path.join(scratch,'fixture-')),repositoryRoot=path.join(workspace,'local'),stateRoot=path.join(workspace,'state');
 fs.mkdirSync(repositoryRoot);for(const dir of ['journals','captures','builds','snapshots'])fs.mkdirSync(path.join(stateRoot,dir),{recursive:true,mode:0o700});
 const selected=name(type),files={...common,[selected]:source(type),[name(type,'remaining')]:source(type,'slug: remaining\n'),...additional};
 if(profiles.THEMES[type]){
  files[card(type)]=image;
  if(type!=='fragments')files['data/lilamaya_social_cards/'+type+'/synthetic.json']=Buffer.from(JSON.stringify({cardHash:hash(image)}));
 }
 if(managed){
  const permalink=foundation.classify({files}).catalog.pages[selected];
  files[foundation.LEDGER]=Buffer.from(JSON.stringify({version:1,documents:[{id:'urn:lilamaya:entry:fixture',path:selected,type,permalink,date:'2020-01-01',sourceHash:hash(files[selected]),assets:profiles.THEMES[type]?{[card(type)]:hash(image)}:{}}]}));
 }
 put(repositoryRoot,selected,localSource||files[selected]);
 const primitives=vm.runInNewContext(api.slice(api.indexOf('function storageError('),api.indexOf('function denyRemoteMutation('))+'\n({directory,snapshot,writeExclusive,readLocalFile,saveLocalFile})',{fs,nodePath:path,crypto,repositoryRoot,console,process});
 const deletion=createDeleteService({...primitives,...(move?{move}:{})});
 const remote=new MockRemote(mockRemote(files)),engine=new Engine(path.join(stateRoot,'journals'));
 const provider=new GitHubProvider({...target,credential:()=>{throw Error('Unexpected network access');},transport:async()=>{throw Error('Unexpected network access');}});
 let offline=false,fault='',writes=0,pendingReads=false,afterPublish=()=>{};
 provider.snapshot=async expected=>{if(offline)throw Error('offline');const current=remote.observe().remote;if(expected&&current.ref.oid!==expected)throw Error('Remote parent changed');return current;};
 provider.actor=async()=>({name:'Fixture',email:'fixture@example.invalid'});
 provider.head=async()=>{if(offline||pendingReads)throw Error('offline');return remote.remote.ref.oid;};
 provider.contains=async(head,wanted)=>head===wanted?{tree:{sha:readRemote(remote.remote).tree}}:null;
 provider.publish=async tx=>{
  writes++;
  if(fault==='before')throw Error('transport failed');
  remote.compareAndSwap(tx);
  afterPublish();
  if(fault==='lost'){pendingReads=true;throw Error('ack lost');}
 };
 provider.deployment=async()=>({state:'failed',message:'Synthetic deployment failure'});
 const service=()=>createRemovalService({engine,provider,stateRoot,storage:primitives,deletion,put});
 let current=service();
 const inspect=()=>current.prepare({path:selected,sha:primitives.readLocalFile(selected).sha});
 const review=async(action)=>{const initial=await inspect();return current.prepare({path:selected,sha:initial.revision,parent:initial.parent,action});};
 const confirm=r=>current.confirm({token:r.token,path:selected,sha:r.revision,confirmation:'DELETE',operation:r.operation});
 return {selected,files,remote,provider,engine,repositoryRoot,stateRoot,primitives,inspect,review,confirm,deletion,
  status:id=>current.status(id,selected),restart:()=>{current=service();},writes:()=>writes,
  edit:bytes=>put(repositoryRoot,selected,bytes),offline:()=>{offline=true;},fault:value=>{fault=value;},
  restoreReads:()=>{pendingReads=false;},onPublish:fn=>{afterPublish=fn;}};
}
function post(f){return readRemote(f.remote.observe().remote).files;}
function recoverBytes(f,id){return fs.readFileSync(path.join(f.repositoryRoot,'backups/editor-deleted',id,'entry/index.md'));}
for(const type of types)test('Remove '+type+' through the approved transaction',async()=>{
 const f=fixture(type,{managed:type==='fragments'});
 const review=await f.review('delete-published');
 assert.equal(review.details.identity,type==='fragments'?'urn:lilamaya:entry:fixture':null);
 const result=await f.confirm(review);
 assert.equal(result.deleted,true);
 assert.equal(result.github,'accepted');
 assert.equal(result.stage,'failed');
 assert.deepEqual(recoverBytes(f,result.recoveryId),f.files[f.selected]);
 if(type==='people'){
  put(f.repositoryRoot,f.selected,recoverBytes(f,result.recoveryId));
  assert.equal(f.primitives.readLocalFile(f.selected).content,f.files[f.selected].toString());
 }
 assert(!post(f)[f.selected]);
 if(profiles.THEMES[type])assert(!post(f)[card(type)]);
 if(type==='essays'||type==='paintings')assert(!post(f)['data/lilamaya_social_cards/'+type+'/synthetic.json']);
 if(type==='fragments')assert.deepEqual(JSON.parse(post(f)[foundation.LEDGER]).documents,[]);
 await assert.rejects(f.confirm(review),/already used/);
 assert.equal(f.writes(),1);
});
test('Unpublish keeps exact draft bytes and supports explicit republication',async()=>{
 const type='ideas',body=source(type,'description: "draft: false"\n','Private changes.  \n\n![Private](private.png)\n');
 const f=fixture(type,{localSource:body});
 const asset='content/ideas/synthetic/private.png';
 put(f.repositoryRoot,asset,image);
 const autosave=path.join(f.repositoryRoot,'backups/editor-autosave/content/ideas/synthetic');
 for(let i=0;i<31;i++)put(autosave,'index.md.older-'+i+'.bak','Existing backup');
 const review=await f.review('unpublish'),result=await f.confirm(review);
 assert.equal(result.draft,true,result.message);
 const local=Buffer.from(f.primitives.readLocalFile(f.selected).content);
 assert.deepEqual(local,Buffer.from(draftVersion(body.toString())));
 assert.deepEqual(recoverBytes(f,result.recoveryId),body);
 assert.deepEqual(fs.readFileSync(path.join(f.repositoryRoot,asset)),image);
 assert.deepEqual(fs.readFileSync(path.join(f.repositoryRoot,'backups/editor-deleted',result.recoveryId,'entry/private.png')),image);
 assert.equal(fs.readdirSync(autosave).length,32);
 assert(!post(f)[f.selected]);
 assert(!post(f)[asset]);
 assert(!Object.values(post(f)).some(bytes=>bytes.includes('Private changes.')));
 const capture=path.join(f.stateRoot,'republish'),remote=f.remote.observe().remote;
 put(capture,f.selected,local);
 put(capture,asset,image);
 put(capture,'PUBLICATION-CAPTURE.json','{"publicationCapture":true}\n');
 const plan=foundation.prepare({localRoot:capture,remote,documentRequest:{desk:true,selected:f.selected,expectedRemoteParent:remote.ref.oid,
  expectedSourceHash:hash(local),expectedAssets:{[asset]:hash(image)},identity:'urn:lilamaya:entry:republish',work:path.join(f.stateRoot,'builds'),target,committer:{name:'Fixture',email:'fixture@example.invalid',time:1794873600}}});
 assert.equal(plan.review.operation,'publish-new');
 assert.equal(plan.review.permalink,review.details.permalink);
 assert.match(Buffer.from(plan.payload.find(p=>p.path===f.selected).bytes,'base64').toString(),/draft: false/);
});
test('Offline draft review is explicit and local recovery leaves the remote untouched',async()=>{
 const f=fixture('ideas');f.offline();
 const review=await f.inspect();assert.equal(review.remoteStatus,'unknown');
 assert(!fs.existsSync(path.join(f.repositoryRoot,'backups')));
 const result=await f.confirm(review);
 assert.deepEqual(recoverBytes(f,result.recoveryId),f.files[f.selected]);
 assert(f.files[f.selected].equals(post(f)[f.selected]));
 assert.equal(f.writes(),0);
});
test('Verified local and remote drafts use local recovery only',async()=>{
 for(const remoteDraft of [false,true]){
  const f=fixture('ideas');f.remote.advance(files=>{if(remoteDraft)files[f.selected]=source('ideas').toString().replace('draft: false','draft: true');else delete files[f.selected];if(remoteDraft)files[f.selected]=Buffer.from(files[f.selected]);});
  const review=await f.inspect();assert.equal(review.remoteStatus,remoteDraft?'remote-draft':'local-draft');
  assert.equal((await f.confirm(review)).deleted,true);assert.equal(f.writes(),0);
 }
});
test('Local change, cancellation and changed remote parent cause no writes',async()=>{
 const f=fixture('ideas'),cancelled=await f.review('unpublish');
 assert(!fs.existsSync(path.join(f.repositoryRoot,'backups')));
 f.edit('newer local bytes');
 await assert.rejects(f.confirm(cancelled),/local draft changed/i);
 f.edit(f.files[f.selected]);const review=await f.review('unpublish');
 f.remote.advance(files=>{files['note.txt']=Buffer.from('new remote parent');});
 await assert.rejects(f.confirm(review),/Remote parent changed/);
 assert.equal(f.writes(),0);
});
test('Direct links block removal and optional connections are reviewed',async()=>{
 const linked=name('ideas','other');
 const targetURL='/ideas/synthetic/';
 const blocked=fixture('ideas',{additional:{[linked]:source('ideas','','[Link]('+targetURL+')\n')}});
 await assert.rejects(blocked.review('unpublish'),/would break a link/);
 const optional=fixture('ideas',{additional:{[linked]:source('ideas','connections:\n  - target: '+targetURL+'\n    relation: related-to\n')}});
 assert.deepEqual((await optional.review('unpublish')).details.connections,[linked]);
 const journey=fixture('journeys',{additional:{[linked]:source('ideas','connections:\n  - target: /journeys/synthetic/\n    relation: belongs-to\n')}});
 await assert.rejects(journey.review('unpublish'),/belongs to this Journey/);
});
test('A legacy alias is included in the reviewed removal proof',async()=>{
 const selected=name('ideas');
 const f=fixture('ideas',{additional:{[selected]:source('ideas','aliases: ["/former-idea/"]\n')}});
 const r=await f.review('unpublish');
 assert.deepEqual(f.engine.load(r.operation).tx.expectedLive.absent,['/former-idea/','/ideas/synthetic/']);
 assert.equal((await f.confirm(r)).draft,true);
});
test('Removing a last entry is blocked if the section navigation would break',async()=>{
 const f=fixture('paintings');
 f.remote.advance(files=>{delete files[name('paintings','remaining')];});
 await assert.rejects(f.review('unpublish'),/break a link.*\/paintings\//);
 assert.equal(f.writes(),0);
});
test('A social card linked from a surviving entry is preserved',async()=>{
 const asset=card('essays'),linked=name('ideas','other');
 const f=fixture('essays',{additional:{
  [linked]:source('ideas','','![Shared](/images/social/essays/synthetic.png)\n')
 }});
 const review=await f.review('unpublish');
 assert(review.details.retainedAssets.includes(asset));
 await f.confirm(review);
 assert(post(f)[asset]);
});
test('Lost acknowledgement reconciles after restart without another write',async()=>{
 const f=fixture('ideas'),r=await f.review('delete-published');
 f.fault('lost');
 const uncertain=await f.confirm(r);
 assert.equal(uncertain.github,'unknown');assert.equal(uncertain.incomplete,true);
 assert.deepEqual(recoverBytes(f,uncertain.recoveryId),f.files[f.selected]);
 f.restoreReads();f.restart();
 const resumed=await f.status(r.operation);
 assert.equal(resumed.deleted,true);assert.equal(resumed.github,'accepted');assert.equal(f.writes(),1);
});
test('A transport failure preserves the active entry and the verified copy',async()=>{
 const f=fixture('ideas'),r=await f.review('delete-published');
 f.fault('before');
 const result=await f.confirm(r);
 assert.equal(result.github,'unknown');assert.equal(result.incomplete,true);
 assert.deepEqual(recoverBytes(f,result.recoveryId),f.files[f.selected]);
 assert.equal(f.primitives.readLocalFile(f.selected).sha,r.revision);
 assert.equal(f.writes(),1);
});
test('An edit during remote submission is preserved for local reconciliation',async()=>{
 const f=fixture('ideas'),r=await f.review('delete-published');
 f.onPublish(()=>f.edit(source('ideas','','New draft after review.\n')));
 const result=await f.confirm(r);
 assert.equal(result.github,'accepted');assert.equal(result.incomplete,true);
 assert.match(f.primitives.readLocalFile(f.selected).content,/New draft/);
 assert.deepEqual(recoverBytes(f,result.recoveryId),f.files[f.selected]);
});
test('Concurrent submissions consume the same review only once',async()=>{
 const f=fixture('ideas'),r=await f.review('delete-published');
 const results=await Promise.allSettled([f.confirm(r),f.confirm(r)]);
 assert.equal(results.filter(result=>result.status==='fulfilled'&&result.value.deleted).length,1);
 assert.equal(results.filter(result=>result.status==='rejected').length,1);
 assert.equal(f.writes(),1);
});
test('Interrupted local move retains the recovery copy and accepted remote outcome',async()=>{
 const f=fixture('ideas',{move:()=>{throw Error('Injected local interruption');}}),r=await f.review('delete-published');
 const result=await f.confirm(r);
 assert.equal(result.github,'accepted');assert.equal(result.incomplete,true);
 assert.deepEqual(recoverBytes(f,result.recoveryId),f.files[f.selected]);
 assert.equal(f.writes(),1);
});
test('Interrupted local finalization verifies a completed move after restart',async()=>{
 const f=fixture('ideas'),r=await f.review('delete-published');
 const append=f.engine.journal.append.bind(f.engine.journal);
 f.engine.journal.append=(id,type,data)=>{
  if(type==='REMOVAL_FINALIZED')throw Error('Injected interruption before recording local completion');
  return append(id,type,data);
 };
 const first=await f.confirm(r);
 assert.equal(first.incomplete,true);
 assert.throws(()=>f.primitives.readLocalFile(f.selected),{code:'ENOENT'});
 f.engine.journal.append=append;
 f.restart();
 const resumed=await f.status(r.operation);
 assert.equal(resumed.deleted,true,resumed.message);
 assert.deepEqual(recoverBytes(f,resumed.recoveryId),f.files[f.selected]);
 assert.equal(f.writes(),1);
});
test.after(()=>fs.rmSync(scratch,{recursive:true,force:true}));

test('Asset identity does not match unrelated filename suffixes',()=>{
 const {resourceIsReferenced}=require('../../scripts/publishing/removal-plan.cjs');
 const selected='content/essays/other/index.md';
 for(const url of ['subscribe-hero.png','support-hero.png'])assert.equal(resourceIsReferenced({reference:url,selected,target:'content/essays/synthetic/hero.png'}),false);
  assert.equal(resourceIsReferenced({reference:'hero.png',selected:'content/essays/synthetic/index.md',target:'content/essays/synthetic/hero.png'}),true);
  assert.equal(resourceIsReferenced({reference:'hero.png',selected:'content/essays/other/index.md',target:'content/essays/synthetic/hero.png'}),false);
  assert.equal(resourceIsReferenced({reference:'../synthetic/hero.png?width=200#crop',selected:'content/essays/other/index.md',target:'content/essays/synthetic/hero.png'}),true);
  assert.equal(resourceIsReferenced({content:'![Shared](../synthetic/hero.png?width=200#crop)',selected,target:'content/essays/synthetic/hero.png'}),true);
  assert.throws(()=>resourceIsReferenced({content:'\ufeff---js\n({hero:"hero.png"})\n---\n',selected,target:'content/essays/synthetic/hero.png'}),/Unsupported front matter fence/);
});
