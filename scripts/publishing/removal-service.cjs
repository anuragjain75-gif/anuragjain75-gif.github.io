'use strict';

const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const matter=require('gray-matter');
const {hash}=require('./engine/editor-publish.cjs');
const {readRemote}=require('./engine/mock-git.cjs');
const {locked,recover}=require('./process-lock.cjs');
const {assertRemovalClear}=require('./provider-runner.cjs');
const foundation=require('./desk-foundation.cjs');
const {createWorkspace}=require('./workspace.cjs');

function draftVersion(content){
 const header=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
 const matches=header?[...header[1].matchAll(/^draft:[ \t]*(true|false)[ \t]*(?:#[^\r\n]*)?\r?$/gm)]:[];
 if(matches.length!==1)throw Error('This entry needs one explicit draft field before it can be kept as a draft.');
 const match=matches[0],start=content.indexOf('\n')+1+match.index+match[0].indexOf(match[1]);
 return content.slice(0,start)+'true'+content.slice(start+match[1].length);
}

function inventorySourceHash(identity,selected){
 return JSON.parse(identity).files.find(file=>file.path===path.posix.basename(selected))?.sha256;
}

function createRemovalService({engine,provider,stateRoot,storage,deletion,put,controlledAttempts,sweepCaptures,retireCaptures}){
 const reviews=new Map(),root=engine.journal.root;
 const expired=r=>!r||r.expires<=Date.now();
 const requestFor=(review)=>({token:review.token,path:review.path,sha:review.revision,confirmation:'DELETE'});
 const local=(p,sha)=>{
  const current=storage.readLocalFile(p);
  if(current.sha!==sha)throw Error('The local draft changed. Save and review it again.');
  return current;
 };
 function consume(input){
  const r=reviews.get(input.token);
  if(expired(r)||r.path!==input.path||r.revision!==input.sha||r.operation!==input.operation||input.confirmation!=='DELETE')throw Error('Review is stale, expired or already used.');
  reviews.delete(input.token);
  return r;
 }
 async function prepare(input){
  const {path:selected,sha,action}=input;
  const current=local(selected,sha);
  const title=matter(current.content).data.title;
  const reviewed=deletion.prepare(selected,sha,title);
  for(const [token,review] of reviews)if(expired(review))reviews.delete(token);
  if(reviews.size>=32)throw Error('Too many open removal reviews.');
  let remote;
  try{remote=await provider.snapshot();}catch(error){if(action)throw Error('Website status could not be verified. Try again when connected.');}
  const raw=remote&&readRemote(remote);
  const published=raw&&foundation.classify(raw).catalog.pages[selected];
  reviewed.remoteStatus=published?'published':!raw?'unknown':raw.files[selected]?'remote-draft':'local-draft';
  reviewed.parent=raw?.parent;
  if(action){
   if(!published||input.parent!==raw.parent)throw Error('The website changed. Open a new review.');
   if(controlledAttempts||!provider.writesEnabled)throw Error('Website removal requires the standard Writing Desk publishing configuration.');
   await locked(root,'prepare-removal',async()=>{
    sweepCaptures?.();
    const workspace=createWorkspace(path.join(stateRoot,'captures'),'removal'),copy=workspace.root;
    try{
     put(copy,selected,Buffer.from(current.content));
     const localIdentity=deletion.identity(selected,sha);
     if(action==='unpublish'&&inventorySourceHash(localIdentity,selected)!==hash(current.content))throw Error('The saved manuscript needs valid UTF-8 before its draft flag can be changed.');
     const documentRequest={desk:true,removal:action,selected,expectedRemoteParent:raw.parent,expectedSourceHash:hash(current.content),
      localRevision:sha,localIdentity,
      draftHash:action==='unpublish'?hash(draftVersion(current.content)):null,
      work:path.join(stateRoot,'builds'),target:{owner:provider.owner,repo:provider.repo,branch:provider.branch},
      committer:{...await provider.actor(),time:Math.floor(Date.now()/1000)}};
     assertRemovalClear(engine,selected);
     const plan=foundation.prepare({localRoot:copy,remote,documentRequest});
     if(action==='delete-published'&&plan.review.retainedAssets.some(p=>p.startsWith(path.posix.dirname(selected)+'/')&&selected.endsWith('/index.md')))throw Error('A shared bundle resource must stay at its current path. You can unpublish this entry and keep its local bundle.');
     local(selected,sha);
     const snapshot=fs.mkdtempSync(path.join(stateRoot,'snapshots/removal-'));
     for(const f of plan.payload)put(snapshot,f.path,Buffer.from(f.bytes,'base64'));
     plan.approvedReview=structuredClone(plan.review);
     reviewed.operation=engine.prepare({plan,localRoot:copy,remote,snapshot,beforeJournalCreate:workspace.handoff}).operationId;
     reviewed.details=plan.review;
    }finally{workspace.close();}
   });
  }
  if(!published||action)reviews.set(reviewed.token,reviewed);
  return reviewed;
 }
 async function confirm(input){
  const r=consume(input);
  if(!r.operation)return locked(root,'local-delete',async()=>{
   assertRemovalClear(engine,r.path);
   if(r.parent&&await provider.head()!==r.parent)throw Error('The website changed. Review this entry again.');
   const result=deletion.execute(input);
   return {...result,message:'The local entry was moved to recovery. The website was unchanged.'};
  });
  try{
   const state=await engine.submit(r.operation,{remote:provider,afterValidation:()=>{
    const operation=engine.load(r.operation),request=operation.descriptor.plan.request.documentRequest;
    local(r.path,r.revision);
    if(deletion.identity(r.path,r.revision)!==request.localIdentity)throw Error('Local resources changed after review.');
    const backup=deletion.backup(requestFor(r));
    if(backup.identity!==request.localIdentity)throw Error('Local resources changed during recovery preparation.');
    engine.journal.append(r.operation,'REMOVAL_BACKUP',{id:backup.id,moveId:crypto.randomUUID()});
   }});
   if(state.submission==='rejected'||state.submission==='not-submitted')throw Error(state.reason||'Website removal was rejected.');
   return status(r.operation,r.path);
  }catch(error){
   const state=engine.load(r.operation).current;
   await retireCaptures?.();
   if(['accepted','unknown'].includes(state.submission))return response(r.operation,r.path,state,'The operation needs reconciliation. Your recovery copy is retained.');
   throw error;
  }
 }
 function response(id,selected,state,message){
  const result=state.localResult||{};
  const fallback=state.submission==='not-submitted'?'No website update was sent.':undefined;
  return {ok:true,operation:id,path:selected,...result,recoveryId:result.recoveryId||state.backup?.id,
   github:state.submission,stage:state.state||'submitted',message:message||state.message||state.reason||fallback,
   incomplete:state.submission==='unknown'||state.submission==='accepted'&&!state.localResult};
 }
 async function status(id,selected){
  const op=engine.load(id),r=op.descriptor.plan.request.documentRequest;
  if(!r.removal||r.selected!==selected)throw Error('This removal does not belong to the selected entry.');
  let note;
  try{
   recover(root);
   await locked(root,id,async()=>{
    let state=engine.load(id).current;
    if(state.submission==='unknown')state=await engine.reconcile(id,{remote:provider});
    if(state.submission!=='accepted')return;
    if(!state.localResult){
     try{
      if(!state.backup)throw Error('The verified recovery copy cannot be established.');
      if(await provider.head()!==op.tx.commit&&readRemote(await provider.snapshot()).files[selected])throw Error('A newer website update restored this entry. The local copy was preserved.');
      if(r.removal==='unpublish'){
       const current=storage.readLocalFile(selected);
       const draft=draftVersion(current.content);
       const identity=deletion.identity(selected,current.sha);
       if(inventorySourceHash(identity,selected)!==r.draftHash){
        if(current.sha!==r.localRevision||hash(draft)!==r.draftHash||identity!==r.localIdentity)throw Error('Local edits changed after review. They were preserved.');
        storage.saveLocalFile(selected,draft,r.localRevision,undefined,{retainBackups:true});
       }
       engine.journal.append(id,'REMOVAL_FINALIZED',{draft:true,sha:storage.readLocalFile(selected).sha,recoveryId:state.backup.id});
      }else{
       const result=deletion.completed(state.backup.moveId,selected,r.localRevision)||
        deletion.execute(requestFor(deletion.prepare(selected,r.localRevision,op.descriptor.plan.review.title)),r.localIdentity,state.backup.moveId);
       engine.journal.append(id,'REMOVAL_FINALIZED',{deleted:true,recoveryId:result.recoveryId});
      }
     }catch(error){note='GitHub update completed. Local recovery or draft update needs attention. '+error.message;}
    }
    if(!['live','failed','cancelled','timed_out','superseded'].includes(state.state))await engine.pollDeployment(id,{remote:provider});
   });
  }catch(error){note='Removal status needs reconciliation. '+error.message;}
  finally{await retireCaptures?.();}
  return response(id,selected,engine.load(id).current,note);
 }
 return {prepare,confirm,status};
}

module.exports={createRemovalService,draftVersion};
