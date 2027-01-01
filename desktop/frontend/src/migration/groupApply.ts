// The general migration plan remains read-only. This is a distinct, reviewed
// group-name-only action for the isolated preview; no renderer paths or rows
// are submitted to select/apply.
import type {MigrationPlan} from './model';
export type GroupApplyBinding={
  SelectPreviewMigrationGroupStage?(source:string,plan:string):Promise<unknown>;
  ApplyPreviewMigrationGroupStage?(ticket:string,manifest:string,consent:boolean):Promise<unknown>;
  CancelPreviewMigrationGroupStage?(ticket:string):Promise<void>;
  ListGroups?():Promise<unknown>;
};
export type NativeGroupApply=Required<Pick<GroupApplyBinding,'SelectPreviewMigrationGroupStage'|'ApplyPreviewMigrationGroupStage'|'ListGroups'>>&Pick<GroupApplyBinding,'CancelPreviewMigrationGroupStage'>;
export const supportsGroupApply=(b:GroupApplyBinding|undefined):b is NativeGroupApply=>!!b&&typeof b.SelectPreviewMigrationGroupStage==='function'&&typeof b.ApplyPreviewMigrationGroupStage==='function'&&typeof b.ListGroups==='function';
type Row={id:string;sourceRow:string;legacyId:string;name:string};
export type StageReview={ticket:string;sourceSHA256:string;planSHA256:string;manifestSHA256:string;groups:Row[];groupCount:number};
type Status='created'|'present_unchanged'|'modified'|'missing';
export type StageReceipt={previouslyApplied:boolean;durabilityUncertain:boolean;created:number;groups:{id:string;status:Status}[]};
const fail=():never=>{throw Error('Unconfirmed group metadata result')};
const obj=(raw:unknown):Record<string,unknown>=>raw!==null&&typeof raw==='object'&&!Array.isArray(raw)?raw as Record<string,unknown>:fail();
const check=(raw:unknown,re:RegExp):string=>typeof raw==='string'&&re.test(raw)?raw:fail();
const digest=/^[0-9a-f]{64}$/,id=/^[0-9a-f]{32}$/;
export function readStage(raw:unknown,plan:MigrationPlan):StageReview|null{
  const out=obj(raw);
  if(out.cancelled===true){if(out.review!=null)fail();return null}
  if(out.cancelled!==false)fail();
  const x=obj(out.review),ticket=check(x.ticket,/^[a-zA-Z0-9_-]{16,128}$/),manifestSHA256=check(x.manifestSHA256,digest);
  if(x.sourceSHA256!==plan.sourceSHA256||x.planSHA256!==plan.planSHA256)fail();
  const items=x.groups;if(!Array.isArray(items)||!items.length||Object.keys(items).length!==items.length||items.length>plan.groups.length||x.groupCount!==items.length)return fail();
  const candidates=new Map(plan.groups.filter(g=>g.disposition==='metadata_candidate'&&!g.issues.length&&g.payload==='plaintext_object').map(g=>[g.sourceRow,g]));
  const seen=new Set<string>(),source=new Set<string>();
  const groups:Row[]=items.map(raw=>{
    const g=obj(raw),row=typeof g.sourceRow==='string'?candidates.get(g.sourceRow):undefined;
    const target=check(g.id,id);
    if(!row||!row.legacyId||!row.name||row.legacyId!==g.legacyId||row.name!==g.name||seen.has(target)||source.has(row.sourceRow))return fail();
    seen.add(target);source.add(row.sourceRow);return {id:target,sourceRow:row.sourceRow,legacyId:row.legacyId,name:row.name};
  });
  return {ticket,manifestSHA256,sourceSHA256:plan.sourceSHA256,planSHA256:plan.planSHA256,groupCount:groups.length,groups};
}
export function readApply(raw:unknown,review:StageReview):StageReceipt{
  const r=obj(raw),items=r.groups;
  if(r.sourceSHA256!==review.sourceSHA256||r.planSHA256!==review.planSHA256||r.manifestSHA256!==review.manifestSHA256||
    r.groupCount!==review.groupCount||typeof r.previouslyApplied!=='boolean'||typeof r.durabilityUncertain!=='boolean'||
    r.created!==(r.previouslyApplied?0:review.groupCount)||!Array.isArray(items)||items.length!==review.groupCount||Object.keys(items).length!==items.length)return fail();
  const expected=new Set(review.groups.map(g=>g.id)),prev=r.previouslyApplied;
  const groups=items.map(w=>{
    const g=obj(w),key=check(g.id,id),state=g.status;
    if(!expected.delete(key)||(prev?!(state==='present_unchanged'||state==='modified'||state==='missing'):state!=='created'))return fail();
    return {id:key,status:state as Status};
  });
  if(expected.size)fail();
  return {previouslyApplied:prev,durabilityUncertain:r.durabilityUncertain,created:prev?0:review.groupCount,groups};
}
export function verifyReadback(raw:unknown,review:StageReview,receipt:StageReceipt){
  if(!Array.isArray(raw)||raw.length>100000||Object.keys(raw).length!==raw.length)return fail();
  const names=new Map(review.groups.map(g=>[g.id,g.name])),seen=new Map<string,{name:string;revision:number}>();
  for(const item of raw){
    const g=obj(item),key=check(g.id,id);
    if(seen.has(key)||typeof g.name!=='string'||typeof g.revision!=='number'||!Number.isSafeInteger(g.revision)||g.revision<1)return fail();
    seen.set(key,{name:g.name,revision:g.revision});
  }
  for(const item of receipt.groups){
    const current=seen.get(item.id);
    if(item.status==='missing'){if(current)fail();continue}
    if(!current)return fail();
    const original=current.name===names.get(item.id)&&current.revision===1;
    if((item.status==='modified')===original)fail();
  }
}
