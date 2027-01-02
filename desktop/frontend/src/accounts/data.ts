// Local display metadata only. Never use these labels as a login identity,
// connection target, URL or credential reference.
export type AccountDraft={label:string;platform:string;remark:string};
export type AccountRecord=AccountDraft&{id:string;revision:number;createdAt:string;updatedAt:string};
export type AccountBinding={
  ListPreviewAccounts():Promise<unknown>;
  CreatePreviewAccount?(label:string,platform:string,remark:string):Promise<unknown>;
  UpdatePreviewAccount?(id:string,revision:number,label:string,platform:string,remark:string):Promise<unknown>;
  DeletePreviewAccount?(id:string,revision:number):Promise<unknown>;
};
export type AccountOutcome='saved'|'conflict'|'durability'|'uncertain';
export type MutationReceipt={account:AccountRecord;outcome:Exclude<AccountOutcome,'uncertain'>};
const invalid=():never=>{throw new Error('Invalid local account metadata')};
const object=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null&&!Array.isArray(x);
const id=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{32}$/.test(x);
const revision=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>0;
// Go's strings.TrimSpace uses Unicode White_Space rather than JS trim (which
// also strips BOM). BOM itself is rejected as Cf by validDisplay.
const isBlank=(s:string)=>/^\p{White_Space}*$/u.test(s);
function validDisplay(x:unknown,max:number,required:boolean,multiline:boolean):x is string{
  if(typeof x!=='string'||Array.from(x).length>max||required&&isBlank(x))return false;
  const probe=multiline?x.replace(/[\n\t]/g,''):x;
  return !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(probe)&&(multiline||!/[\u2028\u2029]/.test(x));
}
export function parseDraft(x:unknown):AccountDraft|undefined{
  if(!object(x)||!validDisplay(x.label,100,true,false)||!validDisplay(x.platform,100,true,false)||!validDisplay(x.remark,2000,false,true))return;
  // Preserve exact text and newline semantics matching the backend store.
  return {label:x.label,platform:x.platform,remark:x.remark};
}
// Guard common accidental pastes of links or sign-in identifiers. This is
// not secret detection. The fields are only free-form display metadata and
// users must not paste any credentials, sessions, URLs or login names.
export function safeDraft(x:unknown):AccountDraft|undefined{
  const d=parseDraft(x);if(!d)return;
  if([d.label,d.platform,d.remark].some(s=>s.includes('://')||/\b(?:https?|ftp|file|mailto|wss?|data|javascript):/i.test(s)))return;
  if([d.label,d.platform].some(s=>/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(s)))return;
  return d;
}
export const sameDraft=(a:AccountDraft,b:AccountDraft)=>a.label===b.label&&a.platform===b.platform&&a.remark===b.remark;
// Compare UTC RFC3339Nano with nanosecond accuracy; JS Date truncates the
// fractional component. Reject noncanonical offsets, impossible dates, and
// Go's zero timestamp. Padding is comparison-only, never persisted.
function timeKey(s:unknown):string|undefined{
  if(typeof s!=='string')return;
  const m=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.([0-9]{0,8}[1-9]))?Z$/.exec(s);if(!m)return;
  const prefix=m[1]!,fraction=m[2]??'';const milli=Date.parse(prefix+'Z');
  if(!Number.isFinite(milli)||new Date(milli).toISOString().slice(0,19)!==prefix||prefix==='0001-01-01T00:00:00'&&!fraction)return;
  return prefix+fraction.padEnd(9,'0');
}
export function parseAccount(x:unknown):AccountRecord{
  if(!object(x)||!id(x.id)||!revision(x.revision)||typeof x.createdAt!=='string'||typeof x.updatedAt!=='string')return invalid();
  const d=safeDraft(x),a=timeKey(x.createdAt),b=timeKey(x.updatedAt);if(!d||!a||!b||b<a)return invalid();
  return {...d,id:x.id,revision:x.revision,createdAt:x.createdAt,updatedAt:x.updatedAt};
}
export function parseAccountList(x:unknown):AccountRecord[]{
  // Store.List explicitly returns a non-nil empty slice; null is unknown,
  // not proof of an empty catalog.
  if(!Array.isArray(x)||x.length>5000||Object.keys(x).length!==x.length)return invalid();
  const records=x.map(parseAccount);if(new Set(records.map(r=>r.id)).size!==records.length)return invalid();return records;
}
export function parseAccountResult(x:unknown,requested:AccountDraft,prior?:AccountRecord,known?:AccountRecord[]):MutationReceipt{
  if(!object(x)||typeof x.conflict!=='boolean'||typeof x.durabilityUncertain!=='boolean'||x.conflict&&x.durabilityUncertain)return invalid();
  const account=parseAccount(x.account);
  if(x.conflict){
    if(!prior||account.id!==prior.id||account.createdAt!==prior.createdAt||account.revision===prior.revision)return invalid();
    return {account,outcome:'conflict'};
  }
  if(!sameDraft(account,requested)||(!prior&&(account.revision!==1||account.createdAt!==account.updatedAt||known?.some(r=>r.id===account.id)))||(prior&&(account.id!==prior.id||account.createdAt!==prior.createdAt||account.revision!==prior.revision+1||timeKey(account.updatedAt)!<timeKey(prior.updatedAt)!)))return invalid();
  return {account,outcome:x.durabilityUncertain?'durability':'saved'};
}
export function matchesRead(receipt:MutationReceipt,rows:AccountRecord[]):boolean{
  const a=receipt.account,b=rows.find(r=>r.id===a.id);
  return !!b&&b.createdAt===a.createdAt&&b.revision>=a.revision&&timeKey(b.updatedAt)!>=timeKey(a.updatedAt)!&&(b.revision>a.revision||sameDraft(a,b)&&a.updatedAt===b.updatedAt);
}
export function canWrite(binding:AccountBinding|undefined,prior?:AccountRecord){return typeof binding?.ListPreviewAccounts==='function'&&typeof(prior?binding.UpdatePreviewAccount:binding.CreatePreviewAccount)==='function'&&(!prior||prior.revision<Number.MAX_SAFE_INTEGER)}
