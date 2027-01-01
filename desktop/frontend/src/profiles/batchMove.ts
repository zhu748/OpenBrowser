import {errorMessage,parseProfile,readSnapshot,type Group,type Profile,type ProfileBinding,type Snapshot} from './data';
import {sameObservedProfile} from './favorite';

export const MAX_BATCH_MOVE=20;
export const supportsBatchMove=(binding:ProfileBinding|undefined)=>typeof binding?.GetPreviewProfileSnapshot==='function'&&typeof binding.RenamePreviewProfile==='function';
export const batchEligible=(row:Profile)=>row.archived===false&&typeof row.favorite==='boolean'&&typeof row.remark==='string'&&typeof row.kernelDigest==='string'&&row.revision>0&&row.revision<Number.MAX_SAFE_INTEGER;
export const sameDestination=(left:Group,right:Group)=>left.id===right.id&&left.name===right.name&&left.revision===right.revision;

export const destinationNameKey=(name:string)=>name.trim().toLowerCase();
export function destinationCounts(groups:readonly Group[]):Map<string,number>{
  const counts=new Map<string,number>();
  for(const group of groups){const key=destinationNameKey(group.name);counts.set(key,(counts.get(key)??0)+1)}
  return counts;
}
function currentDestination(destination:Group,observation:Snapshot|undefined):observation is Snapshot{
  return observation?.consistency==='atomic'&&observation.groups.some(group=>sameDestination(group,destination))&&destinationCounts(observation.groups).get(destinationNameKey(destination.name))===1;
}
function currentSelection(rows:readonly Profile[],destination:Group,observation:Snapshot|undefined){
  if(!currentDestination(destination,observation)||rows.length===0||rows.length>MAX_BATCH_MOVE||new Set(rows.map(row=>row.id)).size!==rows.length)return false;
  const byID=new Map(observation.profiles.map(row=>[row.id,row]));
  return rows.every(row=>{const current=byID.get(row.id);return batchEligible(row)&&!!current&&sameObservedProfile(row,current)});
}

export type MoveReceipt={profile:Profile;durabilityUncertain:boolean};
export function parseMoveReceipt(raw:unknown,prior:Profile,destination:Group):MoveReceipt{
  if(!raw||typeof raw!=='object'||prior.groupId===destination.id||!batchEligible(prior))throw Error('Unconfirmed project move');
  const wire=raw as Record<string,unknown>,profile=parseProfile(wire.profile);
  if(typeof wire.durabilityUncertain!=='boolean'||!sameObservedProfile(profile,{...prior,groupId:destination.id,revision:prior.revision+1}))throw Error('Unconfirmed project move');
  return {profile,durabilityUncertain:wire.durabilityUncertain};
}
export type BatchMoveResult={reason:'moved'|'changed'|'uncertain'|'durability';planned:number;attempted:number;confirmed:number};
type Refresh=()=>Promise<Snapshot|undefined>;
export async function moveSelected(binding:ProfileBinding,rows:readonly Profile[],destination:Group,refresh:Refresh,owned:()=>boolean):Promise<BatchMoveResult|undefined>{
  if(!owned()||!supportsBatchMove(binding))return;
  const planned=rows.filter(row=>row.groupId!==destination.id);
  if(!planned.length)return;
  let attempted=0,reason:BatchMoveResult['reason']='moved';
  const confirmedWire:Profile[]=[];
  // These are deliberately separate ordinary CAS writes, not an atomic batch.
  // Verify the entire explicit selection first, then require each remaining
  // row and destination to still match immediately before the next request.
  for(const [i,row] of planned.entries()){
    if(!owned())return;
    let before:Snapshot|undefined;
    try{before=await readSnapshot(binding)}catch{/* no later mutation */}
    if(!owned())return;
    if(!before){reason='uncertain';break}
    if(!currentSelection(i===0?rows:[row],destination,before)){reason='changed';break}
    attempted++;
    try{
      const receipt=parseMoveReceipt(await binding.RenamePreviewProfile!(row.id,row.revision,row.name,destination.id),row,destination);
      if(!owned())return;
      if(receipt.durabilityUncertain){reason='durability';break}
      confirmedWire.push(receipt.profile);
    }catch(error){
      if(!owned())return;
      reason=errorMessage(error)==='preview record revision is stale'?'changed':'uncertain';break;
    }
  }
  // Always force an authoritative reread after a request (or changed preflight).
  // A receipt alone is not enough to count a move, and matching metadata alone
  // is not enough to confirm a request whose outcome was ambiguous.
  let after:Snapshot|undefined;
  if(!owned())return;
  try{after=await refresh()}catch{/* uncertain readback */}
  if(!owned())return;
  let confirmed=0;
  if(currentDestination(destination,after)){
    const byID=new Map(after.profiles.map(row=>[row.id,row]));
    confirmed=confirmedWire.filter(receipt=>{const row=byID.get(receipt.id);return !!row&&sameObservedProfile(row,receipt)}).length;
  }
  if(reason==='moved'&&confirmed!==planned.length)reason='uncertain';
  return {reason,planned:planned.length,attempted,confirmed};
}
