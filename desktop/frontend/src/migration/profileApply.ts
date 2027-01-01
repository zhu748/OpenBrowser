// Native review is authoritative; the renderer compares all displayed fields
// against its exact source and user-picked target before allowing one apply.
import type {MigrationPlan,ProfilePlan} from './model';
import {errorMessage,parseGroup,parseProfile,uniquePreviewNumbers,rows,validName,type Group} from '../profiles/data';
import {parseVersionGenerations,familyKernel,type VersionGeneration} from '../profiles/versionData';
type Family='chromium'|'firefox';
export type TargetSelection={name:string;groupId:string;groupRevision:number;kernel:string;tag:string;sha256:string;acceptPrerelease:boolean};
export type ProfileApplyBinding={
  InspectPreviewMigrationProfile?(sourceSHA256:string,planSHA256:string,sourceRow:string,legacyId:string):Promise<unknown>;
  ReviewPreviewMigrationProfile?(sourceSHA256:string,planSHA256:string,sourceRow:string,legacyId:string,target:TargetSelection):Promise<unknown>;
  ApplyPreviewMigrationProfile?(ticket:string,reviewSHA256:string,confirmedEmptyMetadataOnly:boolean):Promise<unknown>;
  CancelPreviewMigrationProfile?(ticket:string):Promise<void>;
  ListGroups?():Promise<unknown>;ListInstalledKernels?():Promise<unknown>;ListProfiles?():Promise<unknown>;
  ListArchivedPreviewProfiles?():Promise<unknown>;
};
export type NativeProfileApply=Required<Pick<ProfileApplyBinding,'InspectPreviewMigrationProfile'|'ReviewPreviewMigrationProfile'|'ApplyPreviewMigrationProfile'|'CancelPreviewMigrationProfile'|'ListGroups'|'ListInstalledKernels'|'ListProfiles'|'ListArchivedPreviewProfiles'>>;
export function supportsProfileApply(b:ProfileApplyBinding|undefined):b is NativeProfileApply {
  return !!b&&typeof b.InspectPreviewMigrationProfile==='function'&&typeof b.ReviewPreviewMigrationProfile==='function'&&typeof b.ApplyPreviewMigrationProfile==='function'&&typeof b.CancelPreviewMigrationProfile==='function'&&
    typeof b.ListGroups==='function'&&typeof b.ListInstalledKernels==='function'&&typeof b.ListProfiles==='function'&&typeof b.ListArchivedPreviewProfiles==='function';
}
export type EligibleSource=ProfilePlan&{name:string;legacyId:string;familyHint:Family};
const versionReviewIssues={unspecified:'kernel_version_unspecified',latest_unpinned:'kernel_latest_request_unpinned',unverified_label:'kernel_version_hint_unverified'} as const;
const exactCandidateIssues=(r:ProfilePlan)=>{
  const expected=r.versionRequest==='unspecified'||r.versionRequest==='latest_unpinned'||r.versionRequest==='unverified_label'?versionReviewIssues[r.versionRequest]:undefined;
  return !!expected&&r.issues.length===3&&new Set(r.issues).size===3&&r.issues.includes(expected)&&
    r.issues.includes('browser_data_family_and_version_compatibility_not_checked')&&r.issues.includes('unmapped_fields_retained_only_in_snapshot');
};
export const eligibleSources=(p:MigrationPlan)=>p.profiles.filter((r):r is EligibleSource=>r.status==='active'&&r.disposition==='metadata_candidate'&&r.payload==='plaintext_object'&&
  !!r.name&&!!r.legacyId&&!!r.familyHint&&(r.groupLink==='none'||r.groupLink==='linked')&&exactCandidateIssues(r));
export type ProfileReview={ticket:string;reviewSHA256:string;sourceSHA256:string;planSHA256:string;source:EligibleSource;
  target:TargetSelection&{groupName:string;family:Family;treeSHA256:string;prereleaseKnown:boolean;prerelease:boolean}};
export type ProfileReceipt={sourceSHA256:string;planSHA256:string;sourceRow:string;targetProfileId:string;previewNumber?:number;status:'created'|'present_unchanged'|'modified'|'archived'|'missing';previouslyImported:boolean;exactSource:boolean;durabilityUncertain:boolean};
export type ProfileReviewResult={review:ProfileReview;previous?:never}|{previous:ProfileReceipt;review?:never};
const fail=():never=>{throw Error('Unverified one-profile empty mapping')};
const object=(x:unknown):Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x)?x as Record<string,unknown>:fail();
const digest=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const id=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{32}$/.test(x);
const fixedTag=(s:string)=>/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,119}$/.test(s)&&/[0-9]/.test(s)&&!s.includes('..');
const sourceRow=(x:unknown):x is string=>typeof x==='string'&&/^(?:0|-?[1-9][0-9]{0,18})$/.test(x)&&BigInt(x)>=-(1n<<63n)&&BigInt(x)<(1n<<63n);
function dense(raw:unknown):unknown[]{if(!Array.isArray(raw)||raw.length>10000||Object.keys(raw).length!==raw.length)return fail();return raw}
export function parseTargetInventory(groups:unknown,generations:unknown,source:EligibleSource):{groups:Group[];generations:VersionGeneration[]}{
  return {groups:rows(dense(groups),parseGroup),generations:parseVersionGenerations(dense(generations)).filter(row=>row.kernel===familyKernel(source.familyHint)&&fixedTag(row.tag))};
}
export function validTargetName(name:string){return name===name.trim()&&validName(name)&&!/[\p{Cs}]/u.test(name)}
export function makeTarget(source:EligibleSource,name:string,group:Group|null|undefined,generation:VersionGeneration|undefined,accept:boolean):TargetSelection|null {
  if(!validTargetName(name)||group===undefined||!generation||generation.kernel!==familyKernel(source.familyHint)||
     generation.channel!=='stable'&&!accept||!fixedTag(generation.tag))return null;
  return {name,groupId:group?.id??'',groupRevision:group?.revision??0,kernel:generation.kernel,tag:generation.tag,sha256:generation.sha256,acceptPrerelease:accept};
}
const sameSource=(r:ProfileReceipt,plan:MigrationPlan,source:EligibleSource)=>r.sourceSHA256===plan.sourceSHA256&&r.planSHA256===plan.planSHA256&&r.sourceRow===source.sourceRow;
export function readReceipt(raw:unknown,plan:MigrationPlan,source:EligibleSource):ProfileReceipt {
  const r=object(raw);
  if(!digest(r.sourceSHA256)||!digest(r.planSHA256)||!sourceRow(r.sourceRow)||!id(r.targetProfileId)||(r.previewNumber!==undefined&&(typeof r.previewNumber!=='number'||!Number.isSafeInteger(r.previewNumber)||r.previewNumber<=0))||
    (typeof r.status!=='string'||!['created','present_unchanged','modified','archived','missing'].includes(r.status))||typeof r.previouslyImported!=='boolean'||typeof r.exactSource!=='boolean'||typeof r.durabilityUncertain!=='boolean'||
    (r.status==='created')===r.previouslyImported||r.previouslyImported&&r.durabilityUncertain)return fail();
  const parsed={sourceSHA256:r.sourceSHA256,planSHA256:r.planSHA256,sourceRow:r.sourceRow,targetProfileId:r.targetProfileId,...(typeof r.previewNumber==='number'?{previewNumber:r.previewNumber}:{}),status:r.status as ProfileReceipt['status'],previouslyImported:r.previouslyImported,exactSource:r.exactSource,durabilityUncertain:r.durabilityUncertain};
  if(parsed.exactSource!==sameSource(parsed,plan,source)||!parsed.previouslyImported&&!parsed.exactSource)return fail();
  return parsed;
}
export function readProfileInspection(raw:unknown,plan:MigrationPlan,source:EligibleSource):ProfileReceipt|null{
  const out=object(raw);
  if(out.found===false&&out.previous==null&&out.review==null)return null;
  if(out.found!==true||out.previous==null||out.review!=null)return fail();
  const previous=readReceipt(out.previous,plan,source);
  if(!previous.previouslyImported)return fail();
  return previous;
}
export function verifyActiveInventory(raw:unknown){
  const profiles=rows(dense(raw),parseProfile);
  if(!uniquePreviewNumbers(profiles)||profiles.some(p=>p.archived!==false))return fail();
  return new Set(profiles.map(p=>p.id));
}
export function readProfileReview(raw:unknown,plan:MigrationPlan,source:EligibleSource,target:TargetSelection,group:Group|null,generation:VersionGeneration):ProfileReviewResult {
  const out=object(raw);
  if(out.previous!=null&&out.review==null){
    const prior=readReceipt(out.previous,plan,source);if(!prior.previouslyImported)return fail();return {previous:prior};
  }
  if(out.previous!=null||out.review==null)return fail();
  const r=object(out.review),x=object(r.target);
  if(typeof r.ticket!=='string'||! /^[a-zA-Z0-9_-]{16,128}$/.test(r.ticket)||!digest(r.reviewSHA256)||
    r.sourceSHA256!==plan.sourceSHA256||r.planSHA256!==plan.planSHA256||r.sourceRow!==source.sourceRow||r.legacyId!==source.legacyId||
    r.sourceName!==source.name||r.familyHint!==source.familyHint||r.versionRequest!==source.versionRequest||r.versionHint!==(source.versionHint??'')||
    r.legacyGroupId!==(source.legacyGroupId??'')||r.groupLink!==source.groupLink)return fail();
  if(x.name!==target.name||x.groupId!==target.groupId||x.groupRevision!==target.groupRevision||x.groupName!==(group?.name??'')||
    x.family!==source.familyHint||x.kernel!==target.kernel||x.tag!==target.tag||x.sha256!==target.sha256||!digest(x.treeSHA256)||
    typeof x.prereleaseKnown!=='boolean'||typeof x.prerelease!=='boolean'||x.acceptPrerelease!==target.acceptPrerelease||
    (x.prerelease||!x.prereleaseKnown||target.tag.includes('-'))&&!target.acceptPrerelease||
    generation.channel==='stable'&&(!x.prereleaseKnown||x.prerelease))return fail();
  return {review:{ticket:r.ticket,reviewSHA256:r.reviewSHA256,sourceSHA256:plan.sourceSHA256,planSHA256:plan.planSHA256,source,
    target:{...target,groupName:group?.name??'',family:source.familyHint,treeSHA256:x.treeSHA256,prereleaseKnown:x.prereleaseKnown,prerelease:x.prerelease}}};
}
export function verifyCreated(raw:unknown,r:ProfileReceipt,review:ProfileReview){
  if(r.status!=='created'||r.previouslyImported||!r.exactSource)return fail();
  const profiles=rows(dense(raw),parseProfile),p=profiles.find(row=>row.id===r.targetProfileId),t=review.target;
  if(!uniquePreviewNumbers(profiles)||profiles.some(row=>row.archived!==false)||!p||p.previewNumber!==r.previewNumber||p.name!==t.name||p.groupId!==t.groupId||p.family!==t.family||p.version!==t.tag||p.kernelDigest!==t.sha256||p.revision!==1||
     p.archived!==false||p.favorite!==false||p.remark!==''||p.openBlankPage!==false)return fail();
}

// Independent partition readback: historical receipts contain the original
// target ID, not its complete historical fields. Do not infer unchanged
// metadata from mere presence; only verify its reported active/archive/missing partition.
export function verifyPrevious(active:unknown,archived:unknown,r:ProfileReceipt){
  if(!r.previouslyImported||r.status==='created')return fail();
  const a=rows(dense(active),parseProfile),b=rows(dense(archived),parseProfile);
  if(!uniquePreviewNumbers([...a,...b])||a.some(p=>p.archived!==false)||b.some(p=>p.archived!==true))return fail();
  const activeIDs=new Set(a.map(p=>p.id));if(b.some(p=>activeIDs.has(p.id)))return fail();
  const present=a.find(p=>p.id===r.targetProfileId),foundA=!!present,foundB=b.some(p=>p.id===r.targetProfileId);
  if(r.status==='missing'?(foundA||foundB):r.status==='archived'?!foundB:!foundA)return fail();
  const observed=present??b.find(p=>p.id===r.targetProfileId);
  if(observed&&observed.previewNumber!==r.previewNumber||r.previewNumber!==undefined&&[...a,...b].some(p=>p.id!==r.targetProfileId&&p.previewNumber===r.previewNumber))return fail();
  if(r.status==='present_unchanged'&&present&&(present.revision!==1||present.favorite!==false||present.remark!==''||present.openBlankPage!==false))return fail();
  if(r.status==='modified'&&present&&present.revision===1)return fail();
}

export function isMappingConflict(e:unknown){return ['reviewed profile selection expired or changed; review the exact source again','preview record revision is stale','offline SQLite artifact cohort changed; source preserved','selected snapshot digest differs from expected receipt','explicit valid target name, group revision and exact verified matching-family installed generation required','explicit preview or unknown release acceptance required'].includes(errorMessage(e))}
