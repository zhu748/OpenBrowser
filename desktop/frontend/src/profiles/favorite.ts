import {errorMessage,parseProfile,isActiveProfile,type Profile,type ProfileBinding,type Snapshot} from './data';
export type FavoriteOutcome='saved'|'durability'|'stale'|'uncertain';
export type FavoriteReceipt={profile:Profile;outcome:'saved'|'durability'};
// A legacy host may omit favorite entirely. Do not infer false for unknown
// rows, nor infer capability from a vacuously empty legacy list.
export function knowsFavorites(snapshot:Snapshot|undefined,binding:ProfileBinding|undefined):boolean{
  return !!snapshot&&snapshot.profiles.every(p=>typeof p.favorite==='boolean')&&(snapshot.consistency==='atomic'||snapshot.profiles.length>0||typeof binding?.SetPreviewProfileFavorite==='function');
}
export function canSetFavorite(binding:ProfileBinding|undefined,row:Profile):boolean{
  return isActiveProfile(binding,row)&&typeof binding?.SetPreviewProfileFavorite==='function'&&typeof row.favorite==='boolean'&&(typeof binding?.SetPreviewProfileRemark!=='function'||typeof row.remark==='string')&&typeof row.kernelDigest==='string'&&/^[0-9a-f]{64}$/.test(row.kernelDigest)&&Number.isSafeInteger(row.revision)&&row.revision>0&&row.revision<Number.MAX_SAFE_INTEGER;
}
function sameIdentity(a:Profile,b:Profile):boolean{
  return a.id===b.id&&a.previewNumber===b.previewNumber&&a.name===b.name&&a.groupId===b.groupId&&a.family===b.family&&a.version===b.version&&a.kernelDigest===b.kernelDigest;
}
export function sameObservedProfile(a:Profile,b:Profile):boolean{return sameIdentity(a,b)&&a.revision===b.revision&&a.favorite===b.favorite&&a.remark===b.remark&&a.archived===b.archived&&a.openBlankPage===b.openBlankPage}
export function parseFavoriteResult(raw:unknown,prior:Profile,wanted:boolean):FavoriteReceipt{
  if(typeof prior.favorite!=='boolean'||typeof wanted!=='boolean'||wanted===prior.favorite||typeof prior.kernelDigest!=='string'||!raw||typeof raw!=='object')throw Error('Unconfirmed favorite result');
  const wire=raw as Record<string,unknown>;
  if(typeof wire.durabilityUncertain!=='boolean')throw Error('Unconfirmed favorite durability');
  const profile=parseProfile(wire.profile);
  if(!sameIdentity(profile,prior)||profile.revision!==prior.revision+1||profile.favorite!==wanted||profile.remark!==prior.remark||profile.archived!==prior.archived||profile.openBlankPage!==prior.openBlankPage||prior.archived===true)throw Error('Unconfirmed favorite change');
  return {profile,outcome:wire.durabilityUncertain?'durability':'saved'};
}
export function confirmedFavoriteObservation(receipt:FavoriteReceipt,snapshot:Snapshot|undefined):boolean{
  const current=snapshot?.profiles.find(p=>p.id===receipt.profile.id);
  return !!current&&sameObservedProfile(current,receipt.profile);
}
export function favoriteError(error:unknown):FavoriteOutcome{return errorMessage(error)==='preview record revision is stale'?'stale':'uncertain'}
