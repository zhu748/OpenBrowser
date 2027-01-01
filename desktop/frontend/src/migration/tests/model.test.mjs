import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseMigrationSelection} from '../model.ts';
import {fixturePlan,selected} from './fixture-data.mjs';
const parse=p=>parseMigrationSelection(selected(p)).plan;
test('v1 review-only result projects allowed metadata and counts all issue occurrences',()=>{
 const p=fixturePlan();p.sourcePath='/private/copy';p.groups[0].secret='ignored';p.profiles[0].proxyPassword='ignored';
 const parsed=parse(p);
 assert.equal(parsed.groups.length,21);assert.equal(parsed.profiles.length,3);assert.equal(parsed.issueCounts.extensions_and_assignments_archive_only,5);assert.equal(parsed.issueCounts.unmapped_fields_retained_only_in_snapshot,4);assert.equal(parsed.issueCounts.encrypted_record_not_unlocked,2);assert.equal(parsed.profiles[0].versionHint,'158.0.1.2');
 for(const key of ['sourcePath','secret','proxyPassword','extension_only','extensions','assignments'])if(key==='extensions'||key==='assignments'){assert(!Object.hasOwn(parsed,key))}else assert(!JSON.stringify(parsed).includes(key));
 assert.deepEqual(parseMigrationSelection({cancelled:true}),{cancelled:true});
 assert.equal(parse(fixturePlan(0)).groups.length,0);
});
test('Unknown schemas, apply permissions, missing confirmation gates, invalid digests and noncanonical values reject the entire plan',()=>{
 for(const mut of [p=>p.schema=2,p=>p.applyAllowed=true,p=>p.requiresUserApproval=false,p=>delete p.requiresExplicitKernelMappings,p=>p.sourceSHA256='invalid',p=>p.planSHA256='A'.repeat(64),p=>p.sourceBytes=99,p=>p.sourceBytes=2**40,p=>p.summary.activeRows=2**53,p=>p.groups[0].sourceRow='9223372036854775808',p=>p.groups[0].sourceRow='01',p=>p.groups[0].legacyId='../../private',p=>p.groups[0].name='\u0000invalid',p=>p.groups[0].name='x'.repeat(101),p=>p.profiles[0].versionHint='file:///secret',p=>p.profiles[0].versionRequest='unsupported-unknown',p=>p.profiles[0].familyHint='unknown',p=>p.profiles[0].requiresBrowserDataCompatibilityReview=false,p=>p.profiles[0].requiresInstalledGenerationMapping=false,p=>p.groups[0].payload='new_kind',p=>p.globalIssues.push('unknown_issue'),p=>p.globalIssues.push(p.globalIssues[0]),p=>p.groups[0].disposition='archive_only',p=>p.extensions[0].disposition='metadata_candidate']){
  const p=fixturePlan();mut(p);assert.throws(()=>parse(p),{message:'Invalid read-only migration response'});
 }
 for(const x of [null,{}, {cancelled:'true'}, {cancelled:false}, {cancelled:true,plan:fixturePlan()}])assert.throws(()=>parseMigrationSelection(x));
});
test('Reconciles report, summary, bounded rows, relation and archive consistency',()=>{
 for(const mut of [p=>p.sourceReport.profiles=4,p=>p.sourceReport.safeStorageHeaders=0,p=>p.sourceReport.groups=10001,p=>p.sourceReport.extensions=30000,p=>p.summary.groupCandidates=20,p=>p.summary.profileBlocked=2,p=>p.summary.profileArchived=0,p=>p.summary.danglingAssignments=0,p=>p.summary.activeRows=0,p=>p.summary.additionalColumns=1,p=>p.groups[1].sourceRow=p.groups[0].sourceRow,p=>p.groups[1].legacyId=p.groups[0].legacyId,p=>p.profiles[0].legacyGroupId='absent',p=>p.profiles[1].groupLink='linked',p=>p.profiles[2].disposition='blocked',p=>p.profiles[2].versionHint='123',p=>p.assignments[0].link='dangling',p=>p.assignments[0].legacyExtensionId='missing',p=>p.assignments[0].issues=[],p=>p.globalIssues.pop()]){
  const p=fixturePlan();mut(p);assert.throws(()=>parse(p),{message:'Invalid read-only migration response'});
 }
});
