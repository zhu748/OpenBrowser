"""Offline independent-finalizer contract for bound native location readback."""
import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

WORKFLOW=Path(__file__).resolve().parents[4]/'.github/workflows/wails-native-group-migration.yml'
FINALIZER=textwrap.dedent(WORKFLOW.read_text(encoding='utf-8').split("<<'PY'\n",1)[1].split('\n          PY',1)[0])
PHASES=['native_prerequisites','synthetic_snapshot_and_stage','initial_empty_preview','native_snapshot_chooser_and_review','native_stage_chooser_and_review','explicit_group_consent_and_readback','actual_group_and_profile_pages','first_orderly_shutdown_and_store_proof','native_reopen_same_private_config','reopened_group_and_profile_pages','second_orderly_shutdown_and_source_proof']
PROVEN=['sameOwnedModal','activeWindowMatches','homeSelected','filesTableFound','nameColumnFound','parentMarkerFound','snapshotRowFound','stageRowFound','sourceRowFound','targetRowProven','exactSelectionReadback','exactNativeEntryReadback','entryBoundBeforeSelection','sameEntryReadback','showLocationFound','showLocationAttempted','selectionAttempted','acceptAttempted','openControlFound','openShowing','openEnabled','modalClosed','sourceUnchangedAtClosure']


class ReceiptTests(unittest.TestCase):
    def report(self):
        result={'schema':'ob-native-group-migration-v1','commit':'a'*40,'status':'succeeded','verifiedGroups':2,'verifiedProfiles':0,'nativeReadbackConfirmed':True,'sourceFilesUnchanged':True,'reviewedGroupCount':2,'syntheticSourceFileCount':3,'phases':[{'name':p,'passed':True,'durationMs':1} for p in PHASES]}
        result.update({k:'b'*64 for k in ('appSha256','fixtureSha256','cliSha256','sourceSHA256','planSHA256','manifestSHA256','firstStoreSHA256','reopenedStoreSHA256')})
        result['chooserSelectionProofs']=[dict({k:True for k in PROVEN},title=title,selectionAttempts=1,acceptAttempts=1,observations=4,openActionCount=1,selectedCount=1,entryMode='target_slash' if not focus else 'target',entryFocusedReadback=focus) for title,focus in [('Select a verified offline SQLite snapshot directory',False),('Select a private reviewed group metadata staging directory',True)]]
        return result

    def run_receipt(self,report):
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp);root=base/'native-group-migration-fixture';root.mkdir();path=root/'report.json';path.write_text(json.dumps(report),encoding='utf-8')
            env={**os.environ,'REPORT_DIR':str(root),'RUNNER_TEMP':str(base),'GITHUB_SHA':'a'*40,'NATIVE_OUTCOME':'success'}
            p=subprocess.run([sys.executable,'-c',FINALIZER],env=env,capture_output=True,text=True)
            return p.returncode,json.loads(path.read_text(encoding='utf-8'))

    def test_exact_same_bound_entry_with_or_without_focus_can_complete(self):
        code,result=self.run_receipt(self.report());self.assertEqual(code,0);self.assertEqual(result['status'],'succeeded')

    def test_missing_wrong_or_ambiguous_entry_or_other_gate_never_completes(self):
        for mutate in (lambda p:p.pop('entryBoundBeforeSelection'),lambda p:p.update(sameEntryReadback=False),lambda p:p.update(entryMode='empty'),lambda p:p.update(entryMode='other'),lambda p:p.update(entryMode='target//'),lambda p:p.update(entryMode='snapshot/'),lambda p:p.update(entryMode='unavailable'),lambda p:p.update(entryFocusedReadback='false'),lambda p:p.update(exactNativeEntryReadback=False),lambda p:p.update(activeWindowMatches=False),lambda p:p.update(selectedCount=2),lambda p:p.update(acceptAttempts=2)):
            r=self.report();mutate(r['chooserSelectionProofs'][0]);code,result=self.run_receipt(r);self.assertNotEqual(code,0);self.assertEqual(result['status'],'incomplete');self.assertEqual(result['failureCode'],'native_receipt_unverified')

if __name__=='__main__':unittest.main()
