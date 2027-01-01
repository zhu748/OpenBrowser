// Read-only v1 wire DTO. The planner verifies the digest and freezes the
// source in Go; this renderer checks structure and consistency, not authority.
import type {GroupApplyBinding} from './groupApply';
import type {ProfileApplyBinding} from './profileApply';
import type {MetadataCheckBinding} from "./metadataSQLiteCheck";
export type MigrationBinding=MetadataCheckBinding&GroupApplyBinding&ProfileApplyBinding&{SelectPreviewMigrationPlan(confirmedSnapshot:boolean):Promise<unknown>};
export const reportKeys=['profiles','activeProfiles','trashedProfiles','unclassifiedTrashStatus','groups','extensions','assignments','metaRows','profileDecodeFailures','recordDecodeFailures','safeStorageHeaders','aesHeaders','otherPayload','extraTables'] as const;
export const summaryKeys=['groupCandidates','groupBlocked','profileCandidates','profileBlocked','profileArchived','opaqueProfiles','danglingGroupLinks','archivedExtensions','archivedAssignments','danglingAssignments','invalidAssignments','additionalColumns','additionalSchemaObjects','activeRows','recycledRows','unknownStatusRows'] as const;
export const issueCodes=['invalid_or_unavailable_id','invalid_or_unavailable_name','case_colliding_legacy_id','encrypted_record_not_unlocked','unknown_malformed_or_oversized_payload','duplicate_top_level_json_keys','payload_id_does_not_match_row','payload_name_does_not_match_row','payload_group_does_not_match_row','payload_trash_state_does_not_match_row','unknown_trash_state','recycled_profile_archive_only','legacy_decode_quarantine_present','invalid_group_reference','missing_referenced_group','referenced_group_requires_review','browser_family_unspecified','browser_family_unsupported','kernel_version_unspecified','kernel_latest_request_unpinned','kernel_version_hint_unverified','kernel_version_label_unrecognized','browser_data_family_and_version_compatibility_not_checked','unmapped_fields_retained_only_in_snapshot','missing_referenced_profile','missing_referenced_extension','invalid_extension_assignment_id','additional_schema_content_archived','extensions_and_assignments_archive_only','other_legacy_stores_and_user_data_not_inspected','explicit_approved_plan_and_installed_generation_mapping_required'] as const;
export const payloadKinds=['plaintext_object','opaque_obs1','opaque_obe1','unknown_or_malformed','oversized_uninspected'] as const;
export const groupDispositions=['metadata_candidate','blocked'] as const;
export const dispositions=[...groupDispositions,'archive_only'] as const;
export const groupLinks=['none','invalid','dangling','blocked','linked'] as const;
export const statuses=['unknown','active','recycled'] as const;
export const versionRequests=['unknown','unspecified','latest_unpinned','unverified_label','unsupported'] as const;
const families=['chromium','firefox'] as const;
const assignmentLinks=['archived_linked','invalid','dangling'] as const;
export type Report=Record<typeof reportKeys[number],number>;
export type Summary=Record<typeof summaryKeys[number],number>;
export type IssueCode=typeof issueCodes[number];
export type Disposition=typeof dispositions[number];
export type GroupPlan={sourceRow:string;legacyId?:string;name?:string;payload:typeof payloadKinds[number];disposition:typeof groupDispositions[number];issues:IssueCode[]};
export type ProfilePlan=Omit<GroupPlan,'disposition'>&{disposition:Disposition;legacyGroupId?:string;groupLink:typeof groupLinks[number];legacyNumber?:number;status:typeof statuses[number];familyHint?:typeof families[number];versionHint?:string;versionRequest:typeof versionRequests[number];requiresInstalledGenerationMapping:boolean;requiresBrowserDataCompatibilityReview:true};
export type MigrationPlan={schema:1;sourceSHA256:string;sourceBytes:number;planSHA256:string;sourceReport:Report;summary:Summary;groups:GroupPlan[];profiles:ProfilePlan[];globalIssues:IssueCode[];issueCounts:Partial<Record<IssueCode,number>>};
export type MigrationSelection={cancelled:true}|{cancelled:false;plan:MigrationPlan};
const fail=():never=>{throw new Error('Invalid read-only migration response')};
function object(x:unknown):Record<string,unknown>{return typeof x==='object'&&x!==null&&!Array.isArray(x)?x as Record<string,unknown>:fail()}
function enumeration<const T extends readonly string[]>(x:unknown,options:T):T[number]{return typeof x==='string'&&options.includes(x)?x as T[number]:fail()}
function number(x:unknown,min=0,max=Number.MAX_SAFE_INTEGER):number{return typeof x==='number'&&Number.isSafeInteger(x)&&x>=min&&x<=max?x:fail()}
function sha(x:unknown):string{return typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)?x:fail()}
function sourceRow(x:unknown):string{
  if(typeof x!=='string'||! /^(?:0|-?[1-9][0-9]{0,18})$/.test(x))return fail();
  const n=BigInt(x);return n>=-(1n<<63n)&&n<(1n<<63n)?x:fail();
}
function optionalID(x:unknown,max=64):string|undefined{return x===undefined?undefined:typeof x==='string'&&x.length>0&&x.length<=max&&/^[A-Za-z0-9_-]+$/.test(x)?x:fail()}
function optionalName(x:unknown):string|undefined{return x===undefined?undefined:typeof x==='string'&&x.trim()&&Array.from(x).length<=100&&!/[\p{Cc}\p{Cs}]/u.test(x)?x:fail()}
function optionalVersion(x:unknown):string|undefined{return x===undefined?undefined:typeof x==='string'&&x.length<=40&&!x.includes('..')&&/^[vV]?[0-9]+(?:\.[0-9]+)*(?:[A-Za-z][-A-Za-z0-9._+]*|[-+][A-Za-z0-9._+-]+)?$/.test(x)?x:fail()}
function issues(x:unknown):IssueCode[]{
  if(!Array.isArray(x)||x.length>issueCodes.length||Object.keys(x).length!==x.length)return fail();
  const list=x.map(v=>enumeration(v,issueCodes));if(new Set(list).size!==list.length)return fail();return list;
}
function counts<const K extends readonly string[]>(x:unknown,keys:K):Record<K[number],number>{const raw=object(x);return Object.fromEntries(keys.map(k=>[k,number(raw[k])])) as Record<K[number],number>}
function group(x:unknown):GroupPlan{
  const o=object(x),g={sourceRow:sourceRow(o.sourceRow),legacyId:optionalID(o.legacyId),name:optionalName(o.name),payload:enumeration(o.payload,payloadKinds),disposition:enumeration(o.disposition,groupDispositions),issues:issues(o.issues)};
  if(g.disposition==='metadata_candidate'&&(!g.legacyId||!g.name||g.payload!=='plaintext_object'||g.issues.length!==0))return fail();
  if(g.disposition==='blocked'&&g.issues.length===0)return fail();return g;
}
function profile(x:unknown):ProfilePlan{
  const o=object(x);
  const status=enumeration(o.status,statuses),disposition=enumeration(o.disposition,dispositions),payload=enumeration(o.payload,payloadKinds),groupLink=enumeration(o.groupLink,groupLinks),versionRequest=enumeration(o.versionRequest,versionRequests);
  if(o.requiresInstalledGenerationMapping!==(status!=='recycled')||o.requiresBrowserDataCompatibilityReview!==true)return fail();
  const p:ProfilePlan={sourceRow:sourceRow(o.sourceRow),legacyId:optionalID(o.legacyId),name:optionalName(o.name),legacyGroupId:optionalID(o.legacyGroupId),groupLink,legacyNumber:o.legacyNumber===undefined?undefined:number(o.legacyNumber,1),status,payload,familyHint:o.familyHint===undefined?undefined:enumeration(o.familyHint,families),versionHint:optionalVersion(o.versionHint),versionRequest,requiresInstalledGenerationMapping:status!=='recycled',requiresBrowserDataCompatibilityReview:true,disposition,issues:issues(o.issues)};
  if(!p.issues.includes('browser_data_family_and_version_compatibility_not_checked')||!p.issues.includes('unmapped_fields_retained_only_in_snapshot'))return fail();
  if((status==='recycled')!==(disposition==='archive_only')||status==='recycled'&&!p.issues.includes('recycled_profile_archive_only')||status==='unknown'&&disposition!=='blocked')return fail();
  if((versionRequest==='unverified_label')!==(p.versionHint!==undefined)||versionRequest==='unverified_label'&&!p.issues.includes('kernel_version_hint_unverified'))return fail();
  if((groupLink==='linked'||groupLink==='dangling'||groupLink==='blocked')&&!p.legacyGroupId||groupLink==='none'&&p.legacyGroupId)return fail();
  if(disposition==='metadata_candidate'&&(!p.legacyId||!p.name||!p.familyHint||status!=='active'||payload!=='plaintext_object'||!['none','linked'].includes(groupLink)||!['unspecified','latest_unpinned','unverified_label'].includes(versionRequest)))return fail();
  return p;
}
function extension(x:unknown){const o=object(x);if(o.disposition!=='archive_only')return fail();const e={sourceRow:sourceRow(o.sourceRow),legacyId:optionalID(o.legacyId,100),payload:enumeration(o.payload,payloadKinds),issues:issues(o.issues)};if(!e.issues.includes('extensions_and_assignments_archive_only'))return fail();return e}
function assignment(x:unknown){const o=object(x);if(o.disposition!=='archive_only')return fail();const a={sourceRow:sourceRow(o.sourceRow),legacyProfileId:optionalID(o.legacyProfileId),legacyExtensionId:optionalID(o.legacyExtensionId,100),link:enumeration(o.link,assignmentLinks),issues:issues(o.issues)};if(!a.issues.includes('extensions_and_assignments_archive_only')||(a.link==='invalid')!==(!a.legacyProfileId||!a.legacyExtensionId))return fail();return a}
function list<T extends {sourceRow:string}>(x:unknown,n:number,parse:(v:unknown)=>T):T[]{
  if(!Array.isArray(x)||x.length!==n||Object.keys(x).length!==n)return fail();const rows=x.map(parse);
  if(new Set(rows.map(v=>v.sourceRow)).size!==n)return fail();return rows;
}
function count<T>(list:T[],fn:(v:T)=>boolean){return list.filter(fn).length}
function uniqueIDs<T extends {legacyId?:string}>(rows:T[]){const ids=new Set<string>();for(const row of rows){if(row.legacyId){if(ids.has(row.legacyId))return fail();ids.add(row.legacyId)}}return ids}
function sum(...values:number[]):number{return number(values.reduce((a,b)=>a+b,0))}
function parsePlan(x:unknown):MigrationPlan{
  const o=object(x);
  if(o.schema!==1||o.applyAllowed!==false||o.requiresUserApproval!==true||o.requiresExplicitKernelMappings!==true)return fail();
  const sourceSHA256=sha(o.sourceSHA256),planSHA256=sha(o.planSHA256),sourceBytes=number(o.sourceBytes,100,8*2**30),sourceReport=counts(o.sourceReport,reportKeys),summary=counts(o.summary,summaryKeys),globalIssues=issues(o.globalIssues);
  const r=sourceReport,s=summary;
  if(r.groups>10000||r.profiles>10000||sum(r.groups,r.profiles,r.extensions,r.assignments)>30000)return fail();
  if(!globalIssues.includes('other_legacy_stores_and_user_data_not_inspected')||!globalIssues.includes('unmapped_fields_retained_only_in_snapshot')||!globalIssues.includes('explicit_approved_plan_and_installed_generation_mapping_required'))return fail();
  if(globalIssues.includes('additional_schema_content_archived')!==(s.additionalColumns>0||r.extraTables>0||s.additionalSchemaObjects>0)||globalIssues.includes('extensions_and_assignments_archive_only')!==(r.extensions>0||r.assignments>0))return fail();
  const groups=list(o.groups,r.groups,group),profiles=list(o.profiles,r.profiles,profile),extensions=list(o.extensions,r.extensions,extension),assignments=list(o.assignments,r.assignments,assignment);
  uniqueIDs(groups);const profileIDs=uniqueIDs(profiles),extensionIDs=uniqueIDs(extensions);
  const byGroupID=new Map(groups.filter(g=>g.legacyId).map(g=>[g.legacyId,g.disposition]));
  for(const p of profiles){if(p.groupLink==='linked'&&byGroupID.get(p.legacyGroupId)!=='metadata_candidate'||p.groupLink==='blocked'&&byGroupID.get(p.legacyGroupId)!=='blocked'||p.groupLink==='dangling'&&byGroupID.has(p.legacyGroupId))return fail()}
  const pairs=new Set<string>();for(const a of assignments){if(a.legacyProfileId&&a.legacyExtensionId){const key=a.legacyProfileId+':'+a.legacyExtensionId,linked=profileIDs.has(a.legacyProfileId)&&extensionIDs.has(a.legacyExtensionId);if(pairs.has(key)||a.link!==(linked?'archived_linked':'dangling'))return fail();pairs.add(key)}}
  // Reconcile both the backend's aggregate report and per-row plan summary.
  if(s.groupCandidates!==count(groups,g=>g.disposition==='metadata_candidate')||s.groupBlocked!==r.groups-s.groupCandidates||s.profileCandidates!==count(profiles,p=>p.disposition==='metadata_candidate')||s.profileBlocked!==count(profiles,p=>p.disposition==='blocked')||s.profileArchived!==count(profiles,p=>p.disposition==='archive_only')||s.activeRows!==count(profiles,p=>p.status==='active')||s.recycledRows!==count(profiles,p=>p.status==='recycled')||s.unknownStatusRows!==count(profiles,p=>p.status==='unknown')||r.activeProfiles!==s.activeRows||r.trashedProfiles!==s.recycledRows||r.unclassifiedTrashStatus!==s.unknownStatusRows||r.safeStorageHeaders!==count(profiles,p=>p.payload==='opaque_obs1')||r.aesHeaders!==count(profiles,p=>p.payload==='opaque_obe1')||s.opaqueProfiles!==r.safeStorageHeaders+r.aesHeaders||r.otherPayload!==r.profiles-s.opaqueProfiles||s.danglingGroupLinks!==count(profiles,p=>p.groupLink==='dangling')||s.archivedExtensions!==r.extensions||s.archivedAssignments!==r.assignments||s.danglingAssignments!==count(assignments,a=>a.link==='dangling')||s.invalidAssignments!==count(assignments,a=>a.link==='invalid'))return fail();
  const issueCounts:Partial<Record<IssueCode,number>>={};
  const increment=(list:IssueCode[])=>{for(const issue of list)issueCounts[issue]=(issueCounts[issue]??0)+1};
  increment(globalIssues);for(const records of [groups,profiles,extensions,assignments])for(const row of records)increment(row.issues);
  // Only groups/profiles are retained for row display. Extension/assignment
  // references and all unrecognized fields never reach the UI model.
  return {schema:1,sourceSHA256,sourceBytes,planSHA256,sourceReport,summary,groups,profiles,globalIssues,issueCounts};
}
export function parseMigrationSelection(raw:unknown):MigrationSelection{
  const o=object(raw);if(o.cancelled===true){if(o.plan!==undefined&&o.plan!==null)return fail();return {cancelled:true}}if(o.cancelled!==false)return fail();return {cancelled:false,plan:parsePlan(o.plan)};
}
