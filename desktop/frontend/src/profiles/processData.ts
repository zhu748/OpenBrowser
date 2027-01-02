import type {Profile,ProfileBinding,Snapshot} from './data';
export type ProcessState='running'|'stopping'|'exited'|'failed';
export type ProcessStatus={profileId:string;state:ProcessState;pid:number;exitCode:number;startedAt:string;endedAt?:string;cleanupUnconfirmed:boolean;historyStatus?:'recorded'|'unconfirmed';extensionsLoaded?:number;extensionFailures?:string};
export type Action='start'|'stop'|'observe'|'recovery';
export type Uncertain={action:Action;before?:ProcessStatus};
export type Observation={rows:Map<string,ProcessStatus>;uncertain:Map<string,Uncertain>};
// The Wails backend returns only this exact fixed code for a path preflight
// rejection known to occur before process admission; never substring-match
// a diagnostic or display raw transport errors.
export const launchPathRefused=(message:string)=>message==='preview_launch_path_too_long';
export const launchHostResourcesRefused=(message:string)=>message==='insufficient host resources to launch another browser';
export type LaunchRefusal={reason:'pathTooLong'|'hostResources';family:Profile['family'];version:string;kernelDigest?:string};
export const pathRefusal=(row:Profile):LaunchRefusal=>({reason:'pathTooLong',family:row.family,version:row.version,kernelDigest:row.kernelDigest});
export const hostResourcesRefusal=(row:Profile):LaunchRefusal=>({reason:'hostResources',family:row.family,version:row.version,kernelDigest:row.kernelDigest});
export const sameRefusalGeneration=(row:Profile,refusal:LaunchRefusal|undefined)=>!!refusal&&refusal.family===row.family&&refusal.version===row.version&&refusal.kernelDigest===row.kernelDigest;

export const processEnabled=(binding:ProfileBinding|undefined)=>typeof binding?.ListPreviewProcesses==='function'&&typeof binding.StartPreviewProfile==='function'&&typeof binding.StopPreviewProfile==='function';
const validID=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{32}$/.test(x);
// The Go DTO always uses UTC RFC3339Nano. Normalize nanoseconds before
// parsing so WebKit/system WebViews need only the portable millisecond form;
// retain a full-width UTC key for ordering sub-millisecond receipts.
export function processTime(value:unknown):{date:Date;key:string}|undefined{
  if(typeof value!=='string')return;
  const parts=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  if(!parts)return;
  const fraction=(parts[2]??'').padEnd(9,'0'),date=new Date(parts[1]+'.'+fraction.slice(0,3)+'Z');
  if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,19)!==parts[1])return;
  return {date,key:parts[1]+'.'+fraction};
}
const validState=(x:unknown):x is ProcessState=>x==='running'||x==='stopping'||x==='exited'||x==='failed';
export const activeStatus=(s:ProcessStatus|undefined)=>s?.state==='running'||s?.state==='stopping';
// The legacy Opened tab represents current processes, not historical starts.
// The preview may only claim completeness for a successful inventory and
// manager observation with no recovery or unresolved process identities.
export function observedOpened(snapshot:Snapshot|undefined,state:{
  phase:string;recoveryPhase:string;rows:ReadonlyMap<string,ProcessStatus>;
  recoveries:ReadonlyMap<string,RecoveryState>;uncertain:ReadonlyMap<string,Uncertain>;pending?:unknown;
}):ReadonlySet<string>|undefined {
  if(!snapshot||state.phase!=='ready'||(state.recoveryPhase!=='ready'&&state.recoveryPhase!=='unavailable')||
    state.recoveries.size||state.uncertain.size||state.pending)return;
  const ids=new Set(snapshot.profiles.map(row=>row.id)),opened=new Set<string>();
  for(const row of state.rows.values()){
    if(row.cleanupUnconfirmed)return;
    if(activeStatus(row)){if(!ids.has(row.profileId))return;opened.add(row.profileId);}
  }
  return opened;
}

export function parseProcess(raw:unknown,expectedID?:string):ProcessStatus{
  if(typeof raw!=='object'||raw===null)throw new Error('Invalid observed process');
  const p=raw as Record<string,unknown>,start=processTime(p.startedAt),end=processTime(p.endedAt);
  if(!validID(p.profileId)||(expectedID!==undefined&&p.profileId!==expectedID)||!validState(p.state)
    ||typeof p.pid!=='number'||!Number.isSafeInteger(p.pid)||p.pid<=0
    ||(p.cleanupUnconfirmed!==undefined&&typeof p.cleanupUnconfirmed!=='boolean')||typeof p.exitCode!=='number'||!Number.isSafeInteger(p.exitCode)||typeof p.startedAt!=='string'||!start)throw new Error('Invalid observed process');
  const terminal=p.state==='exited'||p.state==='failed';
  if(terminal&&(!end||end.key<start.key))throw new Error('Invalid terminal process time');
  if(!terminal&&p.endedAt!==undefined&&p.endedAt!=='')throw new Error('Invalid active process time');
  const extensionsLoaded=typeof p.extensionsLoaded==='number'&&p.extensionsLoaded>=0&&Number.isSafeInteger(p.extensionsLoaded)?p.extensionsLoaded:undefined;
  return {profileId:p.profileId,state:p.state,pid:p.pid,exitCode:p.exitCode,startedAt:p.startedAt,cleanupUnconfirmed:p.cleanupUnconfirmed===true,...(extensionsLoaded!==undefined?{extensionsLoaded}:{}),...(typeof p.extensionFailures==='string'&&p.extensionFailures?{extensionFailures:p.extensionFailures}:{}),...(p.historyStatus==='recorded'||p.historyStatus==='unconfirmed'?{historyStatus:p.historyStatus}:{}),...(terminal?{endedAt:p.endedAt as string}:{})};
}
export function parseProcessList(raw:unknown):Map<string,ProcessStatus>{
  // The native process/recovery getters return non-null arrays even for an
  // empty inventory. Null is malformed, never proof that nothing is running.
  if(!Array.isArray(raw)||raw.length>10128)throw new Error('Invalid process list');
  const rows=new Map<string,ProcessStatus>();
  for(const item of raw){const status=parseProcess(item);if(rows.has(status.profileId))throw new Error('Duplicate process observation');rows.set(status.profileId,status);}
  return rows;
}
const sameRun=(a:ProcessStatus,b:ProcessStatus)=>a.profileId===b.profileId&&a.pid===b.pid&&a.startedAt===b.startedAt;
export function reconcile(previous:Observation,rows:Map<string,ProcessStatus>):Observation{
  const uncertain=new Map(previous.uncertain);
  // The supervisor list is bounded and only reflects this process manager.
  // A missing previously active row is not proof that it stopped.
  for(const [id,before] of previous.rows)if((activeStatus(before)||before.cleanupUnconfirmed)&&!rows.has(id)&&!uncertain.has(id))uncertain.set(id,{action:before.cleanupUnconfirmed?'recovery':'observe',before});
  for(const [id,entry] of uncertain){
    const observed=rows.get(id);
    if(!observed)continue;
    if(observed.cleanupUnconfirmed){uncertain.set(id,{action:'recovery',before:observed});continue;}
    if(entry.action==='recovery'){if(entry.before&&!sameRun(entry.before,observed))uncertain.delete(id);continue;}
    if(entry.action==='observe'||!entry.before||!sameRun(entry.before,observed)||
      (entry.action==='stop'&&observed.state!=='running'))uncertain.delete(id);
  }
  // Inventory omits per-command history acknowledgments. Keep one only
  // when PID, profile and exact start instant still describe the same run.
  for(const [id,v] of rows){const prior=previous.rows.get(id);if(!v.historyStatus&&prior?.historyStatus&&sameRun(prior,v))rows.set(id,{...v,historyStatus:prior.historyStatus})}
  return {rows,uncertain};
}

// Persisted recovery markers are not process observations. Never synthesize
// a PID, start time, or terminal state from a marker record.
export type RecoveryState='required'|'unknown';
export function parseRecoveryList(raw:unknown):Map<string,RecoveryState>{
  // The native process/recovery getters return non-null arrays even for an
  // empty inventory. Null is malformed, never proof that nothing is running.
  if(!Array.isArray(raw)||raw.length>10000)throw new Error('Invalid recovery marker list');
  const rows=new Map<string,RecoveryState>();
  for(const item of raw){
    if(typeof item!=='object'||item===null)throw new Error('Invalid recovery marker');
    const r=item as Record<string,unknown>;
    if(!validID(r.profileId)||(r.state!=='required'&&r.state!=='unknown')||rows.has(r.profileId))throw new Error('Invalid recovery marker');
    rows.set(r.profileId,r.state);
  }
  return rows;
}
