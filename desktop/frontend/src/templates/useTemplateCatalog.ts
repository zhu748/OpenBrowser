import {useCallback,useEffect,useRef,useState} from 'react';
import {canCreate,canDelete,canUpdate,decodeDeletion,decodeMutation,decodeTemplate,decodeTemplates,normalizeDraft,sameDraft,sameRef,sameTemplate,type Generation,type TemplateBinding,type TemplateDraft,type TemplateRecord} from './data';

import {canOpenTemplateDraft,resolveTemplateWindowDraft,type TemplateWindowDraft} from './handoff';

type Phase='idle'|'loading'|'ready'|'error'|'unavailable';
type Notice='savedResult'|'conflict'|'durability'|'unknown'|'editUnavailable'|'draftUnavailable'|'reconciled'|'deleteResult'|'deleteChanged'|'deleteConflict'|'deleteDurability'|'deleteUnknown';
export type Editor={kind:'create';owner:TemplateBinding}|{kind:'edit';owner:TemplateBinding;prior:TemplateRecord};
type Operation={kind:'idle'}|{kind:'opening';owner:TemplateBinding}|{kind:'editing';editor:Editor}|{kind:'saving';editor:Editor}|{kind:'confirmDelete'|'deleting';owner:TemplateBinding;prior:TemplateRecord};
const IDLE:Operation={kind:'idle'};
// Retain uncertain mutation safeguards across route remounts for the same
// native list service. A deliberate successful list refresh may reconcile
// and unlock a new edit; the old draft/request is never replayed.
const unresolvedServices=new WeakMap<NonNullable<TemplateBinding['ListPreviewTemplates']>,Notice>();
const key=(b?:TemplateBinding)=>typeof b?.ListPreviewTemplates==='function'?b.ListPreviewTemplates:undefined;
function unresolved(b?:TemplateBinding){const k=key(b);return k?unresolvedServices.get(k):undefined;}
function remember(b:TemplateBinding,n:Notice){const k=key(b);if(k)unresolvedServices.set(k,n);}
function clear(b?:TemplateBinding){const k=key(b);if(k)unresolvedServices.delete(k);}

export function useTemplateCatalog(binding?:TemplateBinding,onMutationBusyChange?:(busy:boolean)=>void){
  const initial=unresolved(binding);
  const [rows,setRows]=useState<TemplateRecord[]|undefined>(),[phase,setPhase]=useState<Phase>('idle');
  const [operation,setOperation]=useState<Operation>(IDLE),[notice,setNotice]=useState<Notice|null>(initial??null),[blocked,setBlocked]=useState(initial!==undefined);
  const mounted=useRef(false),readSeq=useRef(0),opRef=useRef<Operation>(IDLE),busyRef=useRef(false),blockedRef=useRef(initial!==undefined);
  const ownerRef=useRef(binding);ownerRef.current=binding;
  const callback=useRef(onMutationBusyChange);callback.current=onMutationBusyChange;
  const notify=useCallback((value:boolean)=>{if(value!==busyRef.current){busyRef.current=value;callback.current?.(value);}},[]);
  const transition=useCallback((op:Operation)=>{opRef.current=op;if(mounted.current)setOperation(op);notify(op.kind!=='idle');},[notify]);
  const mark=useCallback((n:Notice|null)=>{if(mounted.current)setNotice(n);},[]);
  const markUncertain=useCallback((owner:TemplateBinding,n:Notice)=>{
    remember(owner,n);blockedRef.current=true;
    if(mounted.current){setBlocked(true);setNotice(n);}
  },[]);
  const read=useCallback(async(manual=false):Promise<TemplateRecord[]|null>=>{
    const owner=binding,seq=++readSeq.current;
    if(typeof owner?.ListPreviewTemplates!=='function'){
      if(mounted.current){setRows(undefined);setPhase('unavailable');}
      return null;
    }
    if(mounted.current)setPhase('loading');
    try{
      const next=decodeTemplates(await owner.ListPreviewTemplates());
      if(!mounted.current||seq!==readSeq.current||ownerRef.current!==owner)return null;
      if(!next){setPhase('error');return null;}
      setRows(next);setPhase('ready');
      if(manual&&blockedRef.current){clear(owner);blockedRef.current=false;setBlocked(false);setNotice('reconciled');}
      return next;
    }catch{if(mounted.current&&seq===readSeq.current&&ownerRef.current===owner)setPhase('error');return null;}
  },[binding]);
  const previousOwner=useRef(binding);
  useEffect(()=>{
    mounted.current=true;
    return ()=>{
      mounted.current=false;++readSeq.current;
      // Native in-flight mutations may finish after forced route destruction.
      // Keep the unknown state, never start a second mutation from teardown.
      if(opRef.current.kind==='saving')remember(opRef.current.editor.owner,'unknown');
      if(opRef.current.kind==='deleting')remember(opRef.current.owner,'deleteUnknown');
      opRef.current=IDLE;notify(false);
    };
  },[notify]);
  useEffect(()=>{
    if(previousOwner.current!==binding){previousOwner.current=binding;setRows(undefined);if(opRef.current.kind==='editing'||opRef.current.kind==='confirmDelete')transition(IDLE);}
    const n=unresolved(binding);if(n){blockedRef.current=true;setBlocked(true);setNotice(n);}
    void read();
  },[binding,read,transition]);

  function refresh(){if(opRef.current.kind==='idle')void read(true);}
  function openCreate(){
    if(opRef.current.kind!=='idle'||blockedRef.current||phase!=='ready'||!binding||!canCreate(binding))return;
    mark(null);transition({kind:'editing',editor:{kind:'create',owner:binding}});
  }
  async function openEdit(row:TemplateRecord){
    if(opRef.current.kind!=='idle'||blockedRef.current||phase!=='ready'||!binding||!canUpdate(binding))return;
    const owner=binding;mark(null);const request:Operation={kind:'opening',owner};transition(request);
    const isCurrent=()=>mounted.current&&opRef.current===request;
    const stillOpening=()=>isCurrent()&&ownerRef.current===owner;
    try{
      const current=decodeTemplate(await owner.GetPreviewTemplate!(row.id));
      if(!stillOpening()){if(isCurrent())transition(IDLE);return;}
      if(!current||current.id!==row.id||current.family!==row.family||current.createdAt!==row.createdAt){mark('editUnavailable');await read();if(isCurrent())transition(IDLE);return;}
      transition({kind:'editing',editor:{kind:'edit',owner,prior:current}});
    }catch{if(stillOpening()){mark('editUnavailable');await read();}if(isCurrent())transition(IDLE);}
  }
  async function openWindowDraft(row:TemplateRecord,ready:(seed:TemplateWindowDraft)=>void){
    if(opRef.current.kind!=='idle'||blockedRef.current||phase!=='ready'||!binding||!canOpenTemplateDraft(binding))return;
    const owner=binding;mark(null);const request:Operation={kind:'opening',owner};transition(request);
    const seed=await resolveTemplateWindowDraft(owner,row);
    const isCurrent=()=>mounted.current&&opRef.current===request;
    if(!isCurrent())return;
    if(ownerRef.current!==owner){transition(IDLE);return;}
    if(!seed){mark('draftUnavailable');await read();if(isCurrent())transition(IDLE);return;}
    transition(IDLE);
    ready(seed);
  }
  async function openDelete(row:TemplateRecord){
    if(opRef.current.kind!=='idle'||blockedRef.current||phase!=='ready'||!binding||!canDelete(binding))return;
    const owner=binding;mark(null);const request:Operation={kind:'opening',owner};transition(request);
    const isCurrent=()=>mounted.current&&opRef.current===request;
    const stillOpening=()=>isCurrent()&&ownerRef.current===owner;
    try{
      const current=decodeTemplate(await owner.GetPreviewTemplate!(row.id));
      if(!stillOpening()){if(isCurrent())transition(IDLE);return;}
      // Deletion is stronger than editing: never silently retarget the
      // existing click to a changed revision/name or replacement record.
      if(!current||!sameTemplate(current,row)){mark('deleteChanged');await read();if(isCurrent())transition(IDLE);return;}
      transition({kind:'confirmDelete',owner,prior:current});
    }catch{if(stillOpening()){mark('deleteChanged');await read();}if(isCurrent())transition(IDLE);}
  }
  function closeDelete(){if(opRef.current.kind==='confirmDelete')transition(IDLE);}
  async function deleteConfirmed(confirmed:boolean){
    const op=opRef.current;
    if(confirmed!==true||op.kind!=='confirmDelete'||blockedRef.current||op.owner!==ownerRef.current||!canDelete(op.owner))return;
    const owner=op.owner,prior=op.prior,request:Operation={kind:'deleting',owner,prior};transition(request);
    const current=()=>mounted.current&&opRef.current===request&&ownerRef.current===owner;
    const uncertain=()=>{if(current())markUncertain(owner,'deleteUnknown');else remember(owner,'deleteUnknown');};
    try{
      const raw=await owner.DeletePreviewTemplate!(prior.id,prior.revision,prior.name,true);
      if(!current()){remember(owner,'deleteUnknown');return;}
      const receipt=decodeDeletion(raw,prior);
      if(!receipt){uncertain();await read();return;}
      if(receipt.conflict){mark('deleteConflict');await read();return;}
      // Native receipt is insufficient: independently read the complete list
      // before asserting that this exact row is absent. Do not retry mutation.
      const after=await read();
      if(!current()){remember(owner,'deleteUnknown');return;}
      if(!after||after.some(row=>row.id===prior.id)){uncertain();return;}
      if(receipt.durabilityUncertain)markUncertain(owner,'deleteDurability');
      else mark('deleteResult');
    }catch{
      uncertain();
      if(current())await read();
    }finally{if(mounted.current&&opRef.current===request)transition(IDLE);}
  }
  function closeEditor(){if(opRef.current.kind==='editing')transition(IDLE);}
  async function save(draft:TemplateDraft,verifiedSelection?:Generation){
    const op=opRef.current;
    if(op.kind!=='editing'||blockedRef.current||op.editor.owner!==ownerRef.current)return;
    const owner=op.editor.owner,prior=op.editor.kind==='edit'?op.editor.prior:undefined;
    const valid=normalizeDraft(draft.name,draft.remark,draft);
    if(!valid||!sameDraft(valid,draft)||(prior&&(prior.family!==draft.family||sameDraft(prior,draft)))||
       (prior?typeof owner.UpdatePreviewTemplate!=='function':typeof owner.CreatePreviewTemplate!=='function'))return;
    if((!prior||!sameRef(prior,draft))&&(!verifiedSelection||!sameRef(verifiedSelection,draft)))return;
    transition({kind:'saving',editor:op.editor});
    try{
      const args=[draft.name,draft.remark,draft.family,draft.version,draft.kernelDigest] as const;
      const raw=prior?await owner.UpdatePreviewTemplate!(prior.id,prior.revision,...args):await owner.CreatePreviewTemplate!(...args);
      if(!mounted.current){remember(owner,'unknown');return;}
      const receipt=decodeMutation(raw,draft,prior);
      if(!receipt)markUncertain(owner,'unknown');
      else if(receipt.conflict)mark('conflict');
      else if(receipt.durabilityUncertain)markUncertain(owner,'durability');
      else mark('savedResult');
    }catch{
      if(!mounted.current){remember(owner,'unknown');return;}
      markUncertain(owner,'unknown');
    }
    // Clear the submitted form, then reconcile via read-only list. No
    // optimistic insert/update and no repeat of Create/Update.
    try{await read();}finally{if(mounted.current)transition(IDLE);}
  }
  return {rows,phase,operation,notice,blocked,refresh,openCreate,openEdit,openWindowDraft,closeEditor,save,openDelete,closeDelete,deleteConfirmed,
    busy:operation.kind!=='idle',canCreate:phase==='ready'&&!blocked&&operation.kind==='idle'&&canCreate(binding),
    canUpdate:phase==='ready'&&!blocked&&operation.kind==='idle'&&canUpdate(binding),
    canDelete:phase==='ready'&&!blocked&&operation.kind==='idle'&&canDelete(binding),
    canOpenWindowDraft:phase==='ready'&&!blocked&&operation.kind==='idle'&&canOpenTemplateDraft(binding)};
}
