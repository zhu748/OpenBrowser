// Exercise the old UI's actual transfer:export handler and its sanitizer,
// revision check and atomic file writer. Only the picker and in-memory fixture
// services are substituted. No accounts or real profile directories are read.
'use strict';
const transfer = require('../../../../Browserapp/rebuild/routes/transfer');
const rows = [
  { id: 'p_chromium', name: 'Chromium 示例', engine: 'chromium', userAgent: 'saved-test-UA', groupId: 'g', note:'fixture-marker-only' },
  { id: 'p_firefox', name: 'Firefox 示例', engine: 'firefox', groupId: 'g' },
];
const profiles = new Map(rows.map(r => [r.id, r]));
profiles.revisionOf = () => 1;
const svc = {
  engine: { profiles, profileForEdit(id) { return {profile:profiles.get(id),rev:1}; } },
  data: {groups:[{id:'g',projectName:'测试项目'}]},
  dialog: {async showSaveDialog(){return {filePath:process.argv[2]};}},
  window(){return null;}, enqueueLocal: f=>f(),
};
(async()=>{
 const [,run] = transfer.find(([name])=>name === 'transfer:export');
 const result = await run(svc,{ids:[...profiles.keys()]});
 if(result.count !== rows.length) throw Error('unexpected legacy export count');
})().catch(e=>{console.error(e);process.exitCode=1;});
