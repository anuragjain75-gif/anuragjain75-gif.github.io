'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {lease,reclaimWorkspaces}=require('./workspace.cjs');
const nonSubmitting=new Set(['prepare','prepare-removal','deployment-status','capture-retirement']);
const busy=()=>Error('Another publisher or interrupted operation owns the publication lock. Inspect/recover it before retrying.');

function identity(pid=process.pid){
 const boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
 try{
  const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');
  return {pid,boot,start:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]};
 }catch(error){
  if(error.code==='ENOENT'||error.code==='ESRCH')return null;
  throw error;
 }
}
function guard(root){
 const fd=fs.openSync(root,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
 try{
  if(!lease(fd))throw busy();
  return fd;
 }catch(error){fs.closeSync(fd);throw error;}
}
function clearStale(dir,nonSubmittingOnly){
 const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
 if(!stat)return;
 const file=path.join(dir,'owner.json');
 if(!stat.isDirectory()||!fs.lstatSync(file).isFile())throw Error('Invalid publisher lock; manual inspection required');
 const owner=JSON.parse(fs.readFileSync(file));
 if(!Number.isInteger(owner.pid)||owner.pid<1||typeof owner.boot!=='string'||typeof owner.start!=='string')throw Error('Invalid lock identity; manual inspection required');
 if(nonSubmittingOnly&&!nonSubmitting.has(owner.operation))throw busy();
 const current=identity(owner.pid);
 if(current&&current.boot===owner.boot&&current.start===owner.start)throw Error('The publisher process is still active');
 if(fs.readdirSync(dir).join()!=='owner.json')throw Error('Unexpected publisher recovery files');
 fs.unlinkSync(file);
 fs.rmdirSync(dir);
}
async function locked(root,operation,action){
 const fd=guard(root),dir=path.join(root,'.publisher-lock');
 try{
  const owner={...identity(),operation,nonce:crypto.randomBytes(16).toString('hex')};
  if(!owner.start)throw Error('Publisher owner identity unavailable');
  // These activities cannot hand off a provider write. Interrupted submissions still need explicit recovery.
  if(nonSubmitting.has(operation))clearStale(dir,true);
  try{fs.mkdirSync(dir,{mode:0o700});}catch{throw busy();}
  const file=path.join(dir,'owner.json');
  const ownerFd=fs.openSync(file,'wx',0o600);
  try{fs.writeFileSync(ownerFd,JSON.stringify(owner));fs.fsyncSync(ownerFd);}finally{fs.closeSync(ownerFd);}
  const dirFd=fs.openSync(dir,'r');
  try{fs.fsyncSync(dirFd);}finally{fs.closeSync(dirFd);}
  try{
   if(path.basename(root)==='journals'&&operation!=='capture-retirement')reclaimWorkspaces(path.dirname(root));
   return await action();
  }finally{
   const current=JSON.parse(fs.readFileSync(file));
   if(current.nonce===owner.nonce){fs.unlinkSync(file);fs.rmdirSync(dir);}
  }
 }finally{fs.closeSync(fd);}
}
function recover(root){
 const fd=guard(root);
 try{clearStale(path.join(root,'.publisher-lock'),false);}finally{fs.closeSync(fd);}
}
module.exports={locked,recover};
