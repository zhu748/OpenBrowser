"""Offline exact fixture/ledger/receipt contracts. No download or GUI launch."""
import copy
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from acceptance import (ARCHIVE,TREE,TAG,KERNEL,ASSET_BYTES,SOURCE_KEY,NAME,PHASES,expected_draft,expected_review,compact,verify_profile_json,verify_store,verify_empty_store,validated_kernel_receipt,PREVIEW,group,GateError)
from receipt import CHOOSER_TRUE,HASH_FIELDS,TRUE_FIELDS,FALSE_FIELDS,sanitize
from source_inspection import source_proof

class Contracts(unittest.TestCase):
    def source(self):return ('c'*64,'d'*64)
    def profile_value(self):
        source,plan=self.source();review=expected_review(source,plan);draft=expected_draft();pid='1'*32;did='2'*32
        proof={'sourceSHA256':source,'planSHA256':plan,'sourceRow':'1','reviewSHA256':review,'targetTreeSHA256':TREE,'targetProfileID':pid,'initialDataDirID':did,'initialDraftSHA256':hashlib.sha256(b'openbrowser-preview-import-profile-draft-v1\0'+compact(draft)).hexdigest(),'targetGroupRevision':0,'previewNumber':1}
        return {'schema':2,'groups':{},'profiles':{pid:{'id':pid,**draft,'dataDirId':did,'revision':1,'previewNumber':1}},'retiredDataDirs':{},'profileImports':{SOURCE_KEY:proof},'previewNumberHighWater':1}
    def kernel(self,mode):return {'schema':'ob-native-profile-kernel-fixture-v1','status':'verified','mode':mode,'kernel':KERNEL,'tag':TAG,'archiveSHA256':ARCHIVE,'treeSHA256':TREE,'assetBytes':ASSET_BYTES,'verifiedInventoryCount':1,'browserLaunch':False}
    def test_exact_kernel_fixture_receipt(self):
        self.assertTrue(validated_kernel_receipt(self.kernel('install'),'install'))
        for field,value in [('tag','latest'),('archiveSHA256','a'*64),('treeSHA256','b'*64),('verifiedInventoryCount',2),('browserLaunch',True),('mode','verify'),('status','incomplete')]:
            v=self.kernel('install');v[field]=value;self.assertFalse(validated_kernel_receipt(v,'install'))
    def test_single_profile_ledger_is_exact(self):
        source,plan=self.source();review=expected_review(source,plan);v=self.profile_value();self.assertEqual(verify_profile_json(v,source,plan,review),('1'*32,'2'*32))
        pid='1'*32
        for mutate in (lambda r:r['profiles'][pid].update(name='other'),lambda r:r['profiles'][pid].update(kernelDigest='a'*64),lambda r:r['profiles'][pid].update(cookie='synthetic sentinel'),lambda r:r['profiles'][pid].update(dataDirId=pid),lambda r:r['profiles'][pid].update(revision=True),lambda r:r['profileImports'][SOURCE_KEY].update(targetTreeSHA256='a'*64),lambda r:r['profileImports'][SOURCE_KEY].update(reviewSHA256='b'*64),lambda r:r['profiles'].update(other=r['profiles'][pid]),lambda r:r.update(groupImports={})):
            bad=copy.deepcopy(v);mutate(bad)
            with self.assertRaises(GateError):verify_profile_json(bad,source,plan,review)
    def test_store_reopen_exact_empty_directory_and_hash(self):
        source,plan=self.source();review=expected_review(source,plan)
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp).resolve();path=root/group.STORE_REL;path.parent.mkdir(parents=True,mode=0o700);data=root/PREVIEW/'profiles'/'browser-data';data.mkdir(mode=0o700)
            def write(v):path.write_bytes(compact(v));path.chmod(0o600)
            write({'schema':2,'groups':{},'profiles':{},'retiredDataDirs':{}});self.assertIsInstance(verify_empty_store(root),str)
            write(self.profile_value());d=data/('2'*32);d.mkdir(mode=0o700);first=verify_store(root,source,plan,review);self.assertEqual(verify_store(root,source,plan,review,first),first)
            (d/'synthetic-forbidden-content').write_bytes(b'x')
            with self.assertRaises(GateError):verify_store(root,source,plan,review,first)
    def test_sanitized_complete_receipt_or_fail_closed(self):
        commit='a'*40;r={'schema':'ob-native-profile-migration-v1','commit':commit,'status':'succeeded','phases':[{'name':n,'passed':True,'durationMs':1} for n in PHASES],'verifiedProfiles':1,'verifiedGroups':0,'ownedBrowserProcessCount':0,'syntheticSourceFileCount':3,'kernelInstall':self.kernel('install'),'kernelFinalVerify':self.kernel('verify')}
        r.update({k:'b'*64 for k in HASH_FIELDS});r.update({k:True for k in TRUE_FIELDS});r.update({k:False for k in FALSE_FIELDS})
        chooser={k:True for k in CHOOSER_TRUE};chooser.update(title='Select a verified offline SQLite snapshot directory',entryMode='target_slash',entryFocusedReadback=True,selectionAttempts=1,acceptAttempts=1,selectedCount=1,openActionCount=1,observations=5);r['chooserSelectionProofs']=[chooser,dict(chooser)]
        p=source_proof();p.update(sourceOptionExact=True,sourceSelectionReadback=True,submitFound=True,submitShowing=True,submitEnabled=True,submitActionCount=1,submitActionRecognized=True,submitAttempted=True,submitActionAccepted=True,observations=2);r['sourceInspectionProofs']=[p,dict(p),dict(p)]
        out,ok=sanitize(r,commit,'success');self.assertTrue(ok);self.assertEqual(out['status'],'succeeded')
        for mutate in (lambda x:x.update(cancelNoWriteConfirmed=False),lambda x:x.update(priorMappingNoNewWrite=False),lambda x:x.update(ownedBrowserProcessObserved=True),lambda x:x.update(ownedBrowserProcessCount=1),lambda x:x.update(nativeNoProcessReadback=False),lambda x:x.update(verifiedProfiles=2),lambda x:x.update(reopenedStoreSHA256='c'*64),lambda x:x['kernelInstall'].update(status='incomplete'),lambda x:x['chooserSelectionProofs'][0].update(entryMode='other'),lambda x:x['phases'].pop(),lambda x:x['sourceInspectionProofs'][0].update(submitEnabled=False),lambda x:x['sourceInspectionProofs'][1].update(sourceSelectionReadback=False),lambda x:x['sourceInspectionProofs'].pop()):
            v=copy.deepcopy(r);mutate(v);v['rawPath']='/private/hidden';out,ok=sanitize(v,commit,'success');self.assertFalse(ok);self.assertEqual(out['status'],'incomplete');self.assertNotIn('rawPath',out)
        out,ok=sanitize(r,commit,'failure');self.assertFalse(ok);self.assertEqual(out['status'],'incomplete')

if __name__=='__main__':unittest.main()
