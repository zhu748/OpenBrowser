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
