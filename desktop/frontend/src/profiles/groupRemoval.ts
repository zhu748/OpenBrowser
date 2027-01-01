import {errorMessage,type Group,type ProfileBinding} from './data';
import {coherentArchive,type ArchiveObservation} from './archive';
export type RemovalEligibility={state:'eligible'|'inUse';activeCount:number;archivedCount:number}|{state:'stale'|'unconfirmed'};
export type GroupRemovalReceipt={id:string;deleted:true;durabilityUncertain:boolean};
export type GroupRemovalOutcome='deleted'|'durability'|'stale'|'inUse'|'notChecked'|'uncertain';
export function supportsEmptyGroupRemoval(binding:ProfileBinding|undefined):binding is ProfileBinding{
  // Modern host must supply both complete metadata partitions. A legacy
  // active count alone cannot establish that a project has no archive refs.
  return typeof binding?.GetPreviewProfileSnapshot==='function'&&typeof binding.ListArchivedPreviewProfiles==='function'&&typeof binding.DeleteEmptyPreviewGroup==='function';
}
function completePartitions(observation:ArchiveObservation):boolean{
  const {active,archived}=observation;
  if(active?.consistency!=='atomic'||!coherentArchive(active,archived))return false;
  const ids=new Set(active.groups.map(g=>g.id));
  // The active getter checks its own foreign keys; also fail closed for an
  // archived reference not found in this same observed group inventory.
  return ids.size===active.groups.length&&active.profiles.every(p=>p.groupId===''||ids.has(p.groupId))&&archived!.every(p=>typeof p.favorite==='boolean'&&typeof p.remark==='string'&&typeof p.kernelDigest==='string'&&/^[0-9a-f]{64}$/.test(p.kernelDigest)&&(p.groupId===''||ids.has(p.groupId)));
}
export function reviewEmptyGroup(group:Group,observation:ArchiveObservation):RemovalEligibility{
  if(!completePartitions(observation))return {state:'unconfirmed'};
  const {active,archived}=observation,latest=active!.groups.find(g=>g.id===group.id);
  if(!latest||latest.name!==group.name||latest.revision!==group.revision)return {state:'stale'};
  const activeCount=active!.profiles.filter(p=>p.groupId===group.id).length,archivedCount=archived!.filter(p=>p.groupId===group.id).length;
  return {state:activeCount||archivedCount?'inUse':'eligible',activeCount,archivedCount};
}
export function parseGroupRemovalReceipt(raw:unknown,group:Group):GroupRemovalReceipt{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('Unconfirmed empty project removal');
  const r=raw as Record<string,unknown>;
  if(r.id!==group.id||r.deleted!==true||typeof r.durabilityUncertain!=='boolean')throw Error('Unexpected empty project receipt');
  return {id:group.id,deleted:true,durabilityUncertain:r.durabilityUncertain};
}
export function confirmedGroupRemoval(receipt:GroupRemovalReceipt,observation:ArchiveObservation):boolean{
  if(!completePartitions(observation))return false;
  const {active,archived}=observation;
  return active!.groups.every(g=>g.id!==receipt.id)&&active!.profiles.every(p=>p.groupId!==receipt.id)&&archived!.every(p=>p.groupId!==receipt.id);
}
export function groupRemovalError(e:unknown):GroupRemovalOutcome{
  const message=errorMessage(e);
  return message==='group still has profiles'?'inUse':message==='preview record revision is stale'||message==='preview record not found'?'stale':'uncertain';
}
