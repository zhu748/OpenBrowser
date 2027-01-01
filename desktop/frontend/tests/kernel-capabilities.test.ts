import assert from 'node:assert/strict';
import test from 'node:test';
import {parseKernelCapabilities,capabilityStrings} from '../src/kernelCapabilities.ts';
import {strings} from '../src/strings.ts';
import type {InstalledKernel} from '../src/kernelInstall.ts';
const row:InstalledKernel={key:'kernel',kernel:'camoucat',tag:'v1.0',sha256:'a'.repeat(64),state:'verified'};
const none=()=>({supported:false,evidence:'unreviewed',reason:'PRIVATE FILE PATH'});
const fixture=()=>({target:{kernel:row.kernel,tag:row.tag,archiveSha256:row.sha256,treeSha256:'b'.repeat(64),platform:{os:'linux',arch:'amd64'}},artifactReviewed:false,versionObserved:'PRIVATE VERSION',managedProfileDirectory:none(),uiLanguage:none(),uiTheme:none()});
test('capability proof consumes only exact selected generation and static classifications',()=>{
  const report=parseKernelCapabilities(fixture(),row);
  assert.deepEqual(report,{reviewed:false,platform:'linux/amd64',treeSHA256:'b'.repeat(64),managedProfileDirectory:'unreviewed',uiLanguage:'unreviewed',uiTheme:'unreviewed'});
  assert.ok(!JSON.stringify(report).includes('PRIVATE'));
});
test('exact reviewed evidence remains unconfirmed support',()=>{
  const f=fixture(); f.artifactReviewed=true; f.managedProfileDirectory.evidence='artifact-help'; f.uiLanguage.evidence='upstream-documentation';
  assert.equal(parseKernelCapabilities(f,row).managedProfileDirectory,'artifact-help');
});
test('wrong identity, digest, platform, capability or review state fail closed',()=>{
  for(const invalid of [
    {...fixture(),target:{...fixture().target,kernel:'fingerprint-chromium'}},
    {...fixture(),target:{...fixture().target,tag:'v1.1'}},
    {...fixture(),target:{...fixture().target,archiveSha256:'c'.repeat(64)}},
    {...fixture(),target:{...fixture().target,treeSha256:'invalid'}},
    {...fixture(),target:{...fixture().target,platform:{os:'other',arch:'amd64'}}},
    {...fixture(),uiTheme:{...none(),supported:true}},
    {...fixture(),uiTheme:{...none(),evidence:'unknown'}},
    {...fixture(),uiTheme:{...none(),evidence:'artifact-help'}},
    {...fixture(),artifactReviewed:'false'},
    null,
  ]) assert.throws(()=>parseKernelCapabilities(invalid,row));
  assert.throws(()=>parseKernelCapabilities(fixture(),{...row,state:'corrupt'}));
});
test('localized support language is always explicitly unconfirmed',()=>{
  assert.equal(capabilityStrings(strings('zh')[1]).disabled,'未确认支持');
  assert.equal(capabilityStrings(strings('en')[1]).disabled,'Not confirmed as supported');
  assert.equal(capabilityStrings(strings('ru')[1]).disabled,'Поддержка не подтверждена');
});

test('historic native lifecycle is limited to the exact observed isolated Camoucat generation',()=>{
  const realRow:InstalledKernel={key:'native',kernel:'camoucat',tag:'v159.0-beta.54',sha256:'120c0be0073fb6918fd4af8b0c643cc43454146e39546c59b9b2ae41881e4336',state:'verified'};
  const target={kernel:realRow.kernel,tag:realRow.tag,archiveSha256:realRow.sha256,treeSha256:'714a52225b64f06c3728dca4e7ca0ce5fcfe737cb531b58f3f4852d1f2b2ef22',platform:{os:'linux',arch:'amd64'}};
  const exact={...fixture(),target,artifactReviewed:true,managedProfileDirectory:{...none(),evidence:'native-profile-lifecycle'}};
  assert.equal(parseKernelCapabilities(exact,realRow).managedProfileDirectory,'native-profile-lifecycle');
  for(const forged of [
    {...exact,artifactReviewed:false},
    {...exact,target:{...target,treeSha256:'a'.repeat(64)}},
    {...exact,target:{...target,platform:{os:'windows',arch:'amd64'}}},
    {...exact,uiTheme:{...none(),evidence:'native-profile-lifecycle'}},
    {...exact,uiLanguage:{...none(),evidence:'native-profile-lifecycle'}},
    {...exact,managedProfileDirectory:{supported:true,evidence:'native-profile-lifecycle'}},
  ])assert.throws(()=>parseKernelCapabilities(forged,realRow));
  assert.throws(()=>parseKernelCapabilities({...fixture(),artifactReviewed:true,managedProfileDirectory:{...none(),evidence:'native-profile-lifecycle'}},row));
  assert.match(capabilityStrings(strings('en')[1]).observed,/Historical native lifecycle/);
});

test('historical Jammy rejection belongs solely to exact reviewed Chromium Linux amd64 directory evidence, with legacy reports still accepted',()=>{
 const exactRow:InstalledKernel={key:'negative',kernel:'fingerprint-chromium',tag:'158.0.8127.107',sha256:'c2a1f0aae7e04b66a9e3603275399a15c56fc701658fd9a563e0e075c8050963',state:'verified'};
 const target={kernel:exactRow.kernel,tag:exactRow.tag,archiveSha256:exactRow.sha256,treeSha256:'c296e527fd6a53647aa75ab3c13acc7d7225f883c63f7265e367e7388b2c750d',platform:{os:'linux',arch:'amd64'}};
 const current={...fixture(),target,artifactReviewed:true,managedProfileDirectory:{...none(),evidence:'native-restart-integrity-rejected'}};
 assert.equal(parseKernelCapabilities(current,exactRow).managedProfileDirectory,'native-restart-integrity-rejected');
 assert.equal(parseKernelCapabilities({...current,managedProfileDirectory:{...none(),evidence:'upstream-documentation'}},exactRow).managedProfileDirectory,'upstream-documentation');
 for(const fake of [
  {...current,artifactReviewed:false},
  {...current,target:{...target,treeSha256:'b'.repeat(64)}},
  {...current,target:{...target,platform:{os:'windows',arch:'amd64'}}},
  {...current,target:{...target,platform:{os:'linux',arch:'arm64'}}},
  {...current,target:{...target,platform:{os:'darwin',arch:'amd64'}}},
  {...current,uiLanguage:{...none(),evidence:'native-restart-integrity-rejected'}},
  {...current,uiTheme:{...none(),evidence:'native-restart-integrity-rejected'}},
  {...current,managedProfileDirectory:{supported:true,evidence:'native-restart-integrity-rejected'}},
 ]) assert.throws(()=>parseKernelCapabilities(fake,exactRow));
 for(const different of [{...exactRow,tag:'159.0.0.1'},{...exactRow,sha256:'a'.repeat(64)},{...exactRow,kernel:'camoucat' as const}]){
  assert.throws(()=>parseKernelCapabilities({...current,target:{...target,tag:different.tag,archiveSha256:different.sha256,kernel:different.kernel}},different));
 }
 assert.throws(()=>parseKernelCapabilities(current,{...exactRow,state:'corrupt'}));
 for(const lang of ['zh','en','ru'])assert.match(capabilityStrings(strings(lang)[1]).restartRisk,/53196704696/);
});
