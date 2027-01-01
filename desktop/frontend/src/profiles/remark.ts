import {errorMessage,parseProfile,isActiveProfile,type Profile,type ProfileBinding,type Snapshot} from './data';
import {sameObservedProfile} from './favorite';
import {validRemarkText} from './remarkText';
export type RemarkOutcome='saved'|'durability'|'stale'|'uncertain';
export type RemarkReceipt={profile:Profile;outcome:'saved'|'durability'};
export function knowsRemarks(snapshot:Snapshot|undefined,binding:ProfileBinding|undefined):boolean{
  return !!snapshot&&snapshot.profiles.every(p=>typeof p.remark==='string')&&(snapshot.consistency==='atomic'||snapshot.profiles.length>0||typeof binding?.SetPreviewProfileRemark==='function');
}
export function canSetRemark(binding:ProfileBinding|undefined,row:Profile):boolean{
  return isActiveProfile(binding,row)&&typeof binding?.SetPreviewProfileRemark==='function'&&validRemarkText(row.remark)&&typeof row.favorite==='boolean'&&typeof row.kernelDigest==='string'&&/^[0-9a-f]{64}$/.test(row.kernelDigest)&&Number.isSafeInteger(row.revision)&&row.revision>0&&row.revision<Number.MAX_SAFE_INTEGER;
}
export function parseRemarkResult(raw:unknown,prior:Profile,wanted:string):RemarkReceipt{
  if(prior.archived===true||!validRemarkText(prior.remark)||!validRemarkText(wanted)||wanted===prior.remark||typeof prior.favorite!=='boolean'||typeof prior.kernelDigest!=='string'||!raw||typeof raw!=='object')throw Error('Unconfirmed note result');
  const wire=raw as Record<string,unknown>;
  if(typeof wire.durabilityUncertain!=='boolean')throw Error('Unconfirmed note durability');
  const profile=parseProfile(wire.profile);
  // Exact change of note + revision only; pin, identity, group and observed
  // favorite must be unchanged. Unknown or extra native fields are projected.
  if(!sameObservedProfile(profile,{...prior,remark:wanted,revision:prior.revision+1}))throw Error('Unconfirmed note change');
  return {profile,outcome:wire.durabilityUncertain?'durability':'saved'};
}
export function confirmedRemarkObservation(receipt:RemarkReceipt,snapshot:Snapshot|undefined):boolean{
  const current=snapshot?.profiles.find(p=>p.id===receipt.profile.id);
  return !!current&&sameObservedProfile(current,receipt.profile);
}
export function remarkError(error:unknown):RemarkOutcome{return errorMessage(error)==='preview record revision is stale'?'stale':'uncertain'}
