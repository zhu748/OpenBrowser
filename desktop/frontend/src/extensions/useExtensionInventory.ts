import {useCallback,useEffect,useRef,useState} from 'react';
import {decodeImportResult,decodeList,decodeSelection,knownSelectionToken,supportsImport,type Candidate,type ExtensionBinding,type ExtensionRecord,type ImportBinding,type SelectionKind} from './data';

type ReadPhase='idle'|'loading'|'ready'|'error'|'unavailable';
type Notice='selectionInvalid'|'selectUnknown'|'importUnknown'|'cancelUnknown'|'imported'|'duplicate'|'durability'|'canceled';
type ActiveCandidate=Candidate&{owner:ImportBinding};
export type ImportFlow=
  {kind:'idle'}|{kind:'choose'}|{kind:'selecting';owner:ImportBinding}|
  {kind:'review';candidate:ActiveCandidate}|{kind:'committing'}|{kind:'cancelling'};
const IDLE:ImportFlow={kind:'idle'};
// Retain unknown mutation outcomes across normal route unmount/remount for
// this native service identity. Reloading the host creates a new session.
// No token or metadata is stored here.
const uncertainSessions=new WeakMap<NonNullable<ExtensionBinding['SelectPreviewExtension']>,Notice>();
function sessionKey(owner?:ExtensionBinding){return typeof owner?.SelectPreviewExtension==='function'?owner.SelectPreviewExtension:undefined;}
function sessionNotice(owner?:ExtensionBinding){const key=sessionKey(owner);return key?uncertainSessions.get(key):undefined;}
function rememberUnknown(owner:ExtensionBinding|undefined,reason:Notice){const key=sessionKey(owner);if(key)uncertainSessions.set(key,reason);}
function clearUnknown(owner:ExtensionBinding,reason:Notice){const key=sessionKey(owner);if(key&&uncertainSessions.get(key)===reason)uncertainSessions.delete(key);}
function disposeStaged(owner:ImportBinding,token:string){
  rememberUnknown(owner,'cancelUnknown');
  void cancelOnce(owner,token).then(success=>{if(success)clearUnknown(owner,'cancelUnknown');});
}

async function cancelOnce(owner:ImportBinding,token:string):Promise<boolean>{
  // Wails void responses may be undefined or null. Do not replay a rejected
  // or malformed cancellation; token consumption may have already occurred.
  try{
    const response:unknown=await owner.CancelPreviewExtensionImport(token);
    return response===undefined||response===null;
  }catch{return false;}
}

export function useExtensionInventory(binding?:ExtensionBinding,onMutationBusyChange?:(busy:boolean)=>void){
  const [rows,setRows]=useState<ExtensionRecord[]|undefined>();
  const [phase,setPhase]=useState<ReadPhase>('idle');
  const [flow,setFlow]=useState<ImportFlow>(IDLE);
  const initialUnknown=sessionNotice(binding);
  const [notice,setNotice]=useState<Notice|null>(initialUnknown??null);
  const [blocked,setBlocked]=useState(initialUnknown!==undefined);
  const mounted=useRef(false),readSequence=useRef(0),flowRef=useRef<ImportFlow>(IDLE),locked=useRef(false),blockedRef=useRef(initialUnknown!==undefined);
  const bindingRef=useRef(binding);bindingRef.current=binding;
  const busyCallback=useRef(onMutationBusyChange);busyCallback.current=onMutationBusyChange;
  const notifyBusy=useCallback((value:boolean)=>{if(locked.current!==value){locked.current=value;busyCallback.current?.(value);}},[]);
  const transition=useCallback((next:ImportFlow)=>{
    flowRef.current=next;
    if(mounted.current)setFlow(next);
    notifyBusy(next.kind!=='idle');
  },[notifyBusy]);
  const uncertain=useCallback((reason:Notice,owner=bindingRef.current)=>{
    rememberUnknown(owner,reason);
    blockedRef.current=true;
    if(mounted.current){setBlocked(true);setNotice(reason);}
  },[]);
  const mark=useCallback((value:Notice|null)=>{if(mounted.current)setNotice(value);},[]);

  const refresh=useCallback(async()=>{
    const owner=binding;
    const seq=++readSequence.current;
    if(typeof owner?.ListPreviewExtensions!=='function'){
      if(mounted.current){setRows(undefined);setPhase('unavailable');}
      return;
    }
    if(mounted.current)setPhase('loading');
    try{
      const result=decodeList(await owner.ListPreviewExtensions());
      if(!mounted.current||seq!==readSequence.current||bindingRef.current!==owner)return;
      if(!result){setPhase('error');return;}
      setRows(result);setPhase('ready');
    }catch{
      if(mounted.current&&seq===readSequence.current&&bindingRef.current===owner)setPhase('error');
    }
  },[binding]);

  useEffect(()=>{
    mounted.current=true;
    return ()=>{
      mounted.current=false;
      ++readSequence.current;
      // If the view is destroyed while merely reviewing, dispose of the
      // known staging token once. A select still in flight cleans up its own
      // eventual token. A commit/cancel in flight must never be replayed.
      const current=flowRef.current;
      flowRef.current=IDLE;
      if(current.kind==='review')disposeStaged(current.candidate.owner,current.candidate.token);
      else if(current.kind==='selecting')rememberUnknown(current.owner,'selectUnknown');
      else if(current.kind==='committing')rememberUnknown(bindingRef.current,'importUnknown');
      else if(current.kind==='cancelling')rememberUnknown(bindingRef.current,'cancelUnknown');
      notifyBusy(false);
    };
  },[notifyBusy]);
  const previousBinding=useRef(binding);
  useEffect(()=>{
    if(previousBinding.current!==binding){previousBinding.current=binding;setRows(undefined);}
    const unknown=sessionNotice(binding);
    if(unknown){blockedRef.current=true;setBlocked(true);setNotice(unknown);}
    void refresh();
  },[binding,refresh]);
  const isCurrent=(request:ImportFlow)=>flowRef.current===request;

  function openChooser(){
    if(flowRef.current.kind!=='idle'||blockedRef.current||phase!=='ready'||!supportsImport(binding))return;
    mark(null);transition({kind:'choose'});
  }
  function closeChooser(){if(flowRef.current.kind==='choose')transition(IDLE);}
  async function choose(kind:SelectionKind){
    if(flowRef.current.kind!=='choose'||blockedRef.current||!supportsImport(binding))return;
    const owner=binding;
    const request:ImportFlow={kind:'selecting',owner};
    transition(request);
    let raw:unknown;
    try{raw=await owner.SelectPreviewExtension(kind);}
    catch{
      if(mounted.current&&isCurrent(request)){uncertain('selectUnknown',owner);transition(IDLE);}
      else rememberUnknown(owner,'selectUnknown');
      return;
    }
    let selection:ReturnType<typeof decodeSelection>=null;
    try{selection=decodeSelection(raw);}catch{/* malformed native response */}
    let token:string|null=null;
    try{token=knownSelectionToken(raw);}catch{/* do not guess */}
    if(!mounted.current||!isCurrent(request)){
      if(token)disposeStaged(owner,token);
      else if(selection?.cancelled)clearUnknown(owner,'selectUnknown');
      return;
    }
    if(bindingRef.current!==owner){
      // A replaced native service must not receive a token obtained from an
      // older one. Cancel once through its original owner if possible.
      transition({kind:'cancelling'});
      if(token)await cancelOnce(owner,token);
      if(mounted.current){uncertain('selectUnknown');transition(IDLE);}
      return;
    }
    if(selection?.cancelled){transition(IDLE);return;}
    if(!selection){
      if(token){
        transition({kind:'cancelling'});
        const canceled=await cancelOnce(owner,token);
        if(mounted.current){if(canceled)mark('selectionInvalid');else uncertain('cancelUnknown');transition(IDLE);}
      }else{uncertain('selectUnknown');transition(IDLE);}
      return;
    }
    transition({kind:'review',candidate:{token:selection.token,extension:selection.extension,owner}});
  }
  async function cancel(){
    const current=flowRef.current;
    if(current.kind!=='review')return;
    transition({kind:'cancelling'});
    const success=await cancelOnce(current.candidate.owner,current.candidate.token);
    if(!mounted.current)return;
    if(success)mark('canceled');else uncertain('cancelUnknown',current.candidate.owner);
    transition(IDLE);
  }
  async function confirm(){
    const current=flowRef.current;
    if(current.kind!=='review')return;
    // Consume our local candidate before the asynchronous call. Never cancel
    // or retry this token after a possibly successful commit.
    if(bindingRef.current!==current.candidate.owner){await cancel();return;}
    transition({kind:'committing'});
    try{
      const raw=await current.candidate.owner.CommitPreviewExtensionImport(current.candidate.token);
      if(!mounted.current)return;
      const result=decodeImportResult(raw,current.candidate.extension);
      if(result){
        mark(result.durabilityUncertain?'durability':result.duplicate?'duplicate':'imported');
      }else uncertain('importUnknown',current.candidate.owner);
    }catch{
      if(!mounted.current)return;
      uncertain('importUnknown',current.candidate.owner);
    }
    // This is a read-only reconciliation, not another import. Keep
    // navigation locked until the fresh observation finishes.
    try{await refresh();}
    finally{if(mounted.current)transition(IDLE);}
  }

  return {rows,phase,flow,notice,blocked,refresh,openChooser,closeChooser,choose,cancel,confirm,
    busy:flow.kind!=='idle',canImport:phase==='ready'&&!blocked&&flow.kind==='idle'&&supportsImport(binding)};
}
