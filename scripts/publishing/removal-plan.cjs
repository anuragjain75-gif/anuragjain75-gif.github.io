'use strict';

const fs=require('node:fs'),path=require('node:path');
const matter=require('gray-matter');
const {hash,internals:{canonical,read}}=require('./engine/editor-publish.cjs');
const {buildTree,readRemote}=require('./engine/mock-git.cjs');
const {verifyFoundationFiles}=require('./foundation-lock.cjs');
const foundation=require('./desk-foundation.cjs');
const profiles=require('./profiles.cjs');

function parseDocument(text){
 // Accept the Writing Desk's YAML fence without enabling gray-matter language overrides.
 if(text.charCodeAt(0)===0xfeff)text=text.slice(1);
 const firstLine=text.split('\n',1)[0].trimEnd();
 if(firstLine.startsWith('---')&&firstLine!=='---')throw Error('Unsupported front matter fence.');
 return matter(text,{language:'yaml'});
}
function metadata(bytes){return parseDocument(bytes.toString('utf8')).data;}

function output(dir){
 const files=new Map();
 for(const relative of fs.readdirSync(dir,{recursive:true})){
  const filename=path.join(dir,relative);
  if(!fs.statSync(filename).isFile())continue;
  const url='/'+relative.split('/').map(encodeURIComponent).join('/');
  files.set(url,relative.endsWith('.html')?fs.readFileSync(filename,'utf8'):null);
 }
 return files;
}

function destination(files,url){
 return [url,url.replace(/\/$/,'')+'/index.html'].find(p=>files.has(p));
}

function links(html,url,origin){
 const refs=new Set();
 for(const [,attribute,double,single,bare] of html.matchAll(/\s(href|src|srcset|poster|content)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)){
  const raw=(double??single??bare).replace(/&amp;|&#38;|&#x26;/gi,'&').replace(/^\d+\s*;\s*url\s*=\s*/i,'');
  const values=attribute.toLowerCase()==='srcset'?raw.split(',').map(s=>s.trim().split(/\s+/)[0]):[raw];
  for(const value of values){
   if(!value||value.startsWith('#')||attribute==='content'&&!/^(?:https?:\/\/|\/)/i.test(value))continue;
   let target;
   try{target=new URL(value,origin+url);}catch{continue;}
   if(target.origin===origin)refs.add(target.pathname);
  }
 }
 return refs;
}

function rendered(files,work){
 const build=foundation.buildSite(files,work);
 try{return output(build.out);}finally{fs.rmSync(build.root,{recursive:true,force:true});}
}

function documentResources(text,selected){
 const refs=new Set();
 const {content:body,data}=parseDocument(text);
 function add(reference){
  const raw=reference.trim().replace(/^<|>$/g,'').split(/[?#]/,1)[0];
  if(!raw||raw.startsWith('//')||/^[\w+.-]+:/.test(raw))return;
  try{refs.add(profiles.assetPath(selected,raw));}catch{
   if(raw.startsWith('../')&&selected.endsWith('/index.md')&&!raw.includes('\\')){
    const resolved=path.posix.join(path.posix.dirname(selected),raw);
    if(resolved.startsWith('content/'))refs.add(resolved);
   }
  }
 }
 for(const match of body.matchAll(/!?\[[^\]\n]*\]\(([^)]+)\)/g)){
  add(match[1]);
 }
 for(const key of ['hero','image','src']){
  if(typeof data[key]==='string')add(data[key]);
 }
 return refs;
}
function resourceIsReferenced({reference,content,selected,target}){
 return documentResources(content??('---\nhero: '+JSON.stringify(reference)+'\n---\n'),selected).has(target);
}

function prepare({localRoot,remote,expectedFoundationId,request:r}){
 const raw=readRemote(remote);
 if(raw.parent!==r.expectedRemoteParent)throw Error('The website changed since review.');
 verifyFoundationFiles(raw.files);
 const foundationId=hash(canonical({parent:raw.parent,tree:raw.tree}));
 if(expectedFoundationId&&expectedFoundationId!==foundationId)throw Error('The reviewed website foundation changed.');
 if(!['unpublish','delete-published'].includes(r.removal))throw Error('Unknown website removal operation.');
 const local=read(localRoot,r.selected);
 if(hash(local)!==r.expectedSourceHash)throw Error('The reviewed local manuscript changed.');
 const profile=profiles.profile(r.selected),base=foundation.classify(raw),url=base.catalog.pages[r.selected];
 if(!url||!raw.files[r.selected])throw Error('The selected entry has no published counterpart.');
 const source=raw.files[r.selected],data=metadata(source);
 const record=base.ledger.documents.find(d=>d.path===r.selected);
 if(record&&(record.permalink!==url||record.type!==profile.type))throw Error('The publication ledger disagrees with the selected page.');
 const origin=new URL(/^baseURL\s*=\s*"([^"]+)"/m.exec(raw.files['hugo.toml'].toString())?.[1]).origin;
 const files={...raw.files};
 delete files[r.selected];
 const connections=[];
 const resources=new Set();
 const directory=path.posix.dirname(r.selected)+'/';
 const card=`static/images/social/${profile.type}/${profile.slug}.png`;
 const companion=`data/lilamaya_social_cards/${profile.type}/${profile.slug}.json`;
 // A leaf bundle can own its page resources, but never a nested manuscript or a shared static asset.
 const bundle=Object.keys(raw.files).filter(p=>profile.bundle&&p.startsWith(directory)&&p!==r.selected);
 if(bundle.some(p=>/\.md$/i.test(p)))throw Error('This bundle contains another manuscript. Its resources need manual review.');
 for(const p of bundle)resources.add(p);
 const cardMetadata=raw.files[companion]?JSON.parse(raw.files[companion]):null;
 const companionMatches=raw.files[card]&&cardMetadata&&Object.keys(cardMetadata).join()==='cardHash'&&cardMetadata.cardHash===hash(raw.files[card]);
 const legacyCard=raw.files[card]&&(!raw.files[companion]||companionMatches)&&profiles.THEMES[profile.type]&&
  !Object.keys(base.catalog.pages).concat(Object.keys(base.catalog.drafts)).some(p=>p!==r.selected&&p.startsWith('content/'+profile.type+'/')&&path.posix.basename(p.endsWith('/index.md')?path.posix.dirname(p):p,'.md')===profile.slug);
 if(raw.files[card]&&(record?.assets?.[card]===hash(raw.files[card])||!record&&legacyCard))resources.add(card);
 if(record&&Object.entries(record.assets||{}).some(([p,h])=>!raw.files[p]||hash(raw.files[p])!==h))throw Error('The selected entry has stale ownership evidence.');
 const retained=new Set(Object.keys(record?.assets||{}).filter(p=>!resources.has(p)));
 const remoteOrigin=origin+url;
 const baseline=rendered(raw.files,r.work),page=destination(baseline,url);
 if(!page)throw Error('Hugo could not verify the published page.');
 const selectedLinks=links(baseline.get(page),page,origin);
 for(const p of bundle){
  if(!record?.assets?.[p]&&!selectedLinks.has(new URL(p.slice(directory.length),remoteOrigin).pathname)){
   resources.delete(p);retained.add(p);
  }
 }
 if(profile.type==='fragments'){
  const staticPrefix='static/images/fragments/'+profile.slug+'/';
  for(const p of Object.keys(raw.files).filter(p=>p.startsWith(staticPrefix)&&selectedLinks.has('/'+p.slice(7)))){
   if(!record||record.assets?.[p]===hash(raw.files[p])){resources.add(p);retained.delete(p);}
  }
 }
 if(!record&&resources.has(card)&&!selectedLinks.has('/'+card.slice(7)))resources.delete(card);
 if(raw.files[card]&&!resources.has(card))retained.add(card);
 for(const [p,bytes] of Object.entries(raw.files)){
  if(p===r.selected||!p.startsWith('content/')||!p.endsWith('.md'))continue;
  const other=metadata(bytes);
  if(Array.isArray(other.connections)&&other.connections.some(c=>c?.target===url)){
   if(profile.type==='journeys'&&other.connections.some(c=>c?.target===url&&c.relation==='belongs-to'))throw Error('A writing belongs to this Journey: '+p);
   connections.push(p);
  }
 }
 const sourceOnly=rendered(files,r.work);
 for(const p of resources){
  const published=p.startsWith('static/')?'/'+p.slice(7):new URL(p.slice(directory.length),remoteOrigin).pathname;
   const shared=base.ledger.documents.some(d=>d.path!==r.selected&&Object.hasOwn(d.assets||{},p))||
   [...sourceOnly].some(([file,html])=>html&&links(html,file,origin).has(published))||
   Object.entries(raw.files).some(([file,bytes])=>{
    if(file===r.selected||file===companion||file===foundation.LEDGER)return false;
    if(file.startsWith('content/')&&file.endsWith('.md'))return documentResources(bytes.toString('utf8'),file).has(p);
    if(!/^(data|layouts|assets|static)\//.test(file)||!/(?:html|json|toml|ya?ml|css|js|svg|xml)$/.test(file.split('.').pop()))return false;
    return bytes.toString('utf8').split(/[\s"'()<>]+/).some(value=>{
     try{
      const url=new URL(value,origin+'/');
      return url.origin===origin&&(url.pathname===published||url.pathname==='/'+p);
     }catch{return false;}
    });
   });
  if(shared)retained.add(p);else delete files[p];
 }
 if(!files[card]&&companionMatches)delete files[companion];
 if(record)files[foundation.LEDGER]=Buffer.from(canonical({...base.ledger,documents:base.ledger.documents.filter(d=>d.path!==r.selected)})+'\n');
 const post=foundation.classify({files});
 for(const [p,permalink] of Object.entries(base.catalog.pages))if(p!==r.selected&&post.catalog.pages[p]!==permalink)throw Error('Another public page would change address: '+p);
 const after=[...resources,companion].some(p=>raw.files[p]&&!files[p])?rendered(files,r.work):sourceOnly;
 const absent=new Set([url]);
 for(const [file,html] of baseline)if(html&&/<meta\s+http-equiv\s*=?\s*["']?refresh/i.test(html)&&links(html,file,origin).has(url)){
  absent.add(file.endsWith('/index.html')?file.slice(0,-10):file);
 }
 for(const address of absent)if(destination(after,address))throw Error('Hugo still renders a reviewed page or redirect: '+address);
 for(const [file,html] of after){
  if(!html)continue;
  for(const link of links(html,file,origin)){
   if(absent.has(link)||link===page||destination(baseline,link)&&!destination(after,link))throw Error('Removing this entry would break a link from '+file+' to '+link);
  }
 }
 const changed=Object.keys(raw.files).filter(p=>!files[p]||!files[p].equals(raw.files[p])).sort().map(p=>({
  path:p,action:files[p]?'update':'remove',before:hash(raw.files[p]),after:files[p]?hash(files[p]):null
 }));
 const payload=changed.filter(f=>f.after).map(f=>({path:f.path,hash:f.after,bytes:files[f.path].toString('base64')}));
 const review={operation:r.removal,path:r.selected,title:data.title||r.selected,type:profile.type,permalink:url,expectedParent:raw.parent,identity:record?.id||null,
  localRevision:r.localRevision,localSourceHash:r.expectedSourceHash,localInventoryHash:hash(r.localIdentity),
  files:changed,retainedAssets:[...retained].sort(),connections:connections.sort()};
 const tree=buildTree(Object.fromEntries(Object.entries(files).map(([p,bytes])=>[p,{bytes,mode:raw.modes[p]||'100644'}]))).tree;
 const fileHashes=Object.fromEntries(Object.entries(files).sort().map(([p,b])=>[p,hash(b)]));
 const proof={url,siteOrigin:origin,absent:[...absent].sort()};
 const manifest={version:5,desk:true,target:r.target,expectedRemoteParent:raw.parent,foundationId,identity:{sourceHash:hash(source)},permalink:url,
  exactChanges:changed,expectedPostInventory:{fileHashes,tree},proof,review,committer:r.committer};
 return {id:hash(canonical(manifest)),manifest,review,payload,request:{localRoot,expectedFoundationId,documentRequest:r}};
}

module.exports={prepare,resourceIsReferenced};
