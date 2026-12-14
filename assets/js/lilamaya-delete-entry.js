export const DELETE_KINDS=Object.freeze({essays:'Essay',fragments:'Fragment',paintings:'Painting',people:'Person',works:'Work',ideas:'Idea',traditions:'Tradition',places:'Place',journeys:'Journey'});

export function mountDeleteControl(document,panel,{type,path,reason,prepare,confirm}) {
  const kind=DELETE_KINDS[type];if(!kind)throw Error('Unsupported entry type');
  const element=(tag,text,className)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(className)node.className=className;return node;};
  const section=element('section',undefined,'lilamaya-delete-section'),button=element('button','Unpublish or delete','lilamaya-delete-button'),status=element('p','','lilamaya-metadata-note');
  const dialog=element('dialog',undefined,'lilamaya-delete-dialog'),heading=element('h3','Unpublish or delete '+kind),identity=element('p'),warning=element('p');
  const details=element('details'),scope=element('ul'),actions=element('div',undefined,'lilamaya-delete-actions');
  const cancel=element('button','Cancel','secondary-action'),unpublish=element('button','Unpublish and Keep as Draft','secondary-action');
  const remove=element('button','Delete from Website and Writing Desk','lilamaya-delete-button');
  const submit=element('button','Delete Draft','lilamaya-delete-button'),label=element('label','Type DELETE to confirm.'),input=element('input');
  const feedback=element('p','','lilamaya-metadata-note');
  for(const control of [button,cancel,unpublish,remove,submit])control.type='button';
  heading.id='lilamaya-delete-heading';dialog.setAttribute('aria-labelledby',heading.id);
  input.id='lilamaya-delete-confirmation';input.autocomplete='off';input.spellcheck=false;label.htmlFor=input.id;
  status.setAttribute('role','status');feedback.setAttribute('role','alert');
  details.append(element('summary','Review Details'),scope);
  actions.append(unpublish,remove,submit,cancel);
  dialog.append(heading,identity,warning,details,label,input,actions,feedback);
  section.append(button,status,dialog);panel.append(section);
  let busy=false,review=null,destroyed=false;
  function refresh() {
    const message=reason()||'';
    const blocked=!!(busy||message);
    if(button.title!==message)button.title=message;
    for(const [control,disabled] of [
      [button,blocked],[cancel,busy],[unpublish,blocked],[remove,blocked],
      [submit,blocked||!review||input.value!=='DELETE']
    ]){
      if(control.disabled!==disabled)control.disabled=disabled;
    }
  }
  function close(){if(busy)return;dialog.close();review=null;input.value='';feedback.textContent='';button.focus();}
  function display(value){
    if(value.path!==path||value.type!==type||!Array.isArray(value.files)||!value.files.includes(path))throw Error('The review does not match the open entry.');
    review=value;
    const choose=value.remoteStatus==='published'&&!value.operation;
    unpublish.hidden=remove.hidden=!choose;
    label.hidden=input.hidden=submit.hidden=choose;
    identity.textContent=value.title+' · '+kind;
    submit.textContent=value.details?.operation==='unpublish'?'Confirm Unpublish':value.operation?'Confirm Deletion':
      value.remoteStatus==='unknown'?'Move Local Entry to Recovery':'Delete Draft';
    label.textContent=value.details?.operation==='unpublish'?'Type DELETE to confirm removal from the website.':'Type DELETE to confirm.';
    warning.textContent=choose?'Unpublish keeps an editable draft on this computer. Delete removes the website page and moves the local entry to recovery.':value.operation?
      (value.details.operation==='unpublish'?'The website page will be removed. Your complete editable draft stays on this computer.':'The website page will be removed and your local entry moved to recovery.')+
      ' Live removal requires a successful deployment.':
      (value.remoteStatus==='unknown'?'Website status could not be checked. This only moves the local entry to recovery.':
      value.remoteStatus==='remote-draft'?'A draft exists on GitHub and will remain there. This only moves the local entry to recovery.':'This moves the local draft to recovery.');
    const rows=value.details?[
      value.details.permalink,
      ...value.details.files.map(row=>row.action+' '+row.path),
      ...value.details.retainedAssets.map(file=>'Preserved resource · '+file),
      ...value.details.connections.map(file=>'Optional connection disappears from '+file)
    ]:[...value.files,...(value.references?.items||[]).map(item=>'Local connection · '+item.path)];
    scope.replaceChildren(...rows.map(name=>element('li',name)));
    input.value='';feedback.textContent='';
    if(!dialog.open)dialog.showModal();
    if(choose)unpublish.focus();else input.focus();
  }
  async function reviewAction(action){
    if(busy||reason())return;
    busy=true;refresh();
    if(action)feedback.textContent='Checking the website and reviewing files…';else status.textContent='Checking the saved entry…';
    try {
      const value=await prepare(action?{action,parent:review.parent}:undefined);
      if(destroyed)return;
      if(reason())throw Error(reason());
      display(value);status.textContent='';
    }catch(error){if(!destroyed)(action?feedback:status).textContent=error.message;}
    finally{busy=false;if(!destroyed)refresh();}
  }
  cancel.addEventListener('click',close);
  dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();else{review=null;input.value='';}});
  input.addEventListener('input',refresh);
  button.addEventListener('click',()=>reviewAction());
  unpublish.addEventListener('click',()=>reviewAction('unpublish'));
  remove.addEventListener('click',()=>reviewAction('delete-published'));
  submit.addEventListener('click',async()=>{
    if(busy||!review||input.value!=='DELETE')return;
    const blocked=reason();if(blocked){feedback.textContent=blocked;refresh();return;}
    busy=true;refresh();feedback.textContent=review.operation?'Securing recovery and updating the website…':'Moving this entry to recovery…';
    try{const result=await confirm(review,input.value);if(!destroyed){dialog.close();status.textContent=result?.message||'Recovery move completed.';}}
    catch(error){if(!destroyed)feedback.textContent=error.message;}
    finally{busy=false;if(!destroyed)refresh();}
  });
  refresh();return {refresh,destroy(){destroyed=true;if(dialog.open)dialog.close();section.remove();}};
}
