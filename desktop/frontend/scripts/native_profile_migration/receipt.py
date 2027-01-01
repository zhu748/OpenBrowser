"""Validate bounded native one-profile receipt; do not export arbitrary UI data."""
import json
import os
from pathlib import Path
import re
from acceptance import PHASES,CODES,KERNEL_FAILURE_CODES,STEPS,HASH,validated_kernel_receipt
from source_inspection import source_proof

CHOOSER_TRUE=('sameOwnedModal','activeWindowMatches','homeSelected','filesTableFound','nameColumnFound','parentMarkerFound','snapshotRowFound','stageRowFound','sourceRowFound','targetRowProven','exactSelectionReadback','exactNativeEntryReadback','entryBoundBeforeSelection','sameEntryReadback','showLocationFound','showLocationAttempted','selectionAttempted','acceptAttempted','openControlFound','openShowing','openEnabled','modalClosed','sourceUnchangedAtClosure')
HASH_FIELDS=('appSha256','settingsFixtureSHA256','cliSHA256','kernelFixtureSHA256','sourceSHA256','planSHA256','reviewSHA256','firstStoreSHA256','reopenedStoreSHA256')
TRUE_FIELDS=('cancelNoWriteConfirmed','emptyDataDirConfirmed','priorMappingNoNewWrite','sourceFilesUnchanged','nativeNoProcessReadback')
FALSE_FIELDS=('browserLaunchRequested','ownedBrowserProcessObserved')

def chooser(p):
    return (type(p) is dict and p.get('title')=='Select a verified offline SQLite snapshot directory' and all(p.get(k) is True for k in CHOOSER_TRUE)
            and p.get('entryMode') in ('target','target_slash') and type(p.get('entryFocusedReadback')) is bool
            and all(type(p.get(k)) is int and p[k]==1 for k in ('selectionAttempts','acceptAttempts','selectedCount','openActionCount'))
            and type(p.get('observations')) is int and 3<=p['observations']<=100)

def source_inspection(p,complete=False):
    model=source_proof()
    if type(p) is not dict or set(p)!=set(model):return False
    for k,v in model.items():
        if type(v) is bool and type(p[k]) is not bool:return False
        if type(v) is int and (type(p[k]) is not int or not 0<=p[k]<=(48 if k=='observations' else 12)):return False
    if p['submitActionAccepted'] and not p['submitAttempted']:return False
    if p['submitAttempted'] and not (p['sourceOptionExact'] and p['sourceSelectionReadback'] and p['submitFound'] and p['submitShowing'] and p['submitEnabled'] and p['submitActionRecognized'] and p['submitActionCount']==1):return False
    if p['submitActionRecognized'] and not (p['submitFound'] and p['submitShowing'] and p['submitEnabled'] and p['submitActionCount']==1):return False
    if not p['submitFound'] and (p['submitShowing'] or p['submitEnabled'] or p['submitActionCount']):return False
    return not complete or p['submitActionAccepted'] and p['observations']>=2


def bounded_phases(rows):
    result=[]
    if type(rows) is list:
        for p,expected in zip(rows,PHASES):
            if type(p) is not dict or set(p)!={'name','passed','durationMs'} or p['name']!=expected or type(p['passed']) is not bool or type(p['durationMs']) is not int or not 0<=p['durationMs']<=720000:break
            result.append(p)
            if not p['passed']:break
    return result

def success(r,commit):
    return (type(r) is dict and r.get('schema')=='ob-native-profile-migration-v1' and r.get('commit')==commit and r.get('status')=='succeeded'
            and type(r.get('phases')) is list and r['phases']==bounded_phases(r['phases']) and len(r['phases'])==len(PHASES) and all(p['passed'] for p in r['phases'])
            and all(type(r.get(k)) is str and HASH.fullmatch(r[k]) for k in HASH_FIELDS)
            and r['firstStoreSHA256']==r['reopenedStoreSHA256'] and type(r.get('verifiedProfiles')) is int and r['verifiedProfiles']==1 and type(r.get('verifiedGroups')) is int and r['verifiedGroups']==0 and type(r.get('ownedBrowserProcessCount')) is int and r['ownedBrowserProcessCount']==0 and type(r.get('syntheticSourceFileCount')) is int and r['syntheticSourceFileCount']==3
            and all(r.get(k) is True for k in TRUE_FIELDS) and all(r.get(k) is False for k in FALSE_FIELDS)
            and validated_kernel_receipt(r.get('kernelInstall'),'install') and validated_kernel_receipt(r.get('kernelFinalVerify'),'verify')
            and type(r.get('chooserSelectionProofs')) is list and len(r['chooserSelectionProofs'])==2 and all(chooser(p) for p in r['chooserSelectionProofs'])
            and type(r.get('sourceInspectionProofs')) is list and len(r['sourceInspectionProofs'])==3 and all(source_inspection(p,True) for p in r['sourceInspectionProofs']))

def sanitize(r,commit,outcome):
    valid=outcome=='success' and success(r,commit)
    if type(r) is not dict or r.get('commit')!=commit or r.get('schema')!='ob-native-profile-migration-v1':r={}
    out={'schema':'ob-native-profile-migration-v1','commit':commit,'status':'succeeded' if valid else 'incomplete','nativeOutcome':outcome if outcome in ('success','failure','skipped','cancelled') else 'unconfirmed','phases':bounded_phases(r.get('phases')),
         'scope':'one reviewed synthetic metadata row -> unique empty profile only','limits':['Exact official Linux x64 stable Chromium 158.0.8127.107 installed/verified, never intentionally launched.','No legacy browser content, credentials, identity, full migration or other OS proof.','Private X11/DBus/HOME; no external navigation; network namespace not asserted.']}
    for k in HASH_FIELDS:
        if type(r.get(k)) is str and HASH.fullmatch(r[k]):out[k]=r[k]
    for k in TRUE_FIELDS+FALSE_FIELDS:
        if type(r.get(k)) is bool:out[k]=r[k]
    for k,max_value in (('verifiedProfiles',1),('verifiedGroups',0),('ownedBrowserProcessCount',0),('syntheticSourceFileCount',3)):
        if type(r.get(k)) is int and 0<=r[k]<=max_value:out[k]=r[k]
    for k,mode in (('kernelInstall','install'),('kernelFinalVerify','verify')):
        if validated_kernel_receipt(r.get(k),mode):out[k]=r[k]
    proofs=r.get('chooserSelectionProofs')
    if type(proofs) is list and len(proofs)<=2:
        out['chooserSelectionProofs']=[{k:p[k] for k in CHOOSER_TRUE+('title','entryMode','entryFocusedReadback','selectionAttempts','acceptAttempts','selectedCount','openActionCount','observations')} for p in proofs if chooser(p)]
    inspections=r.get('sourceInspectionProofs')
    if type(inspections) is list and len(inspections)<=3:
        out['sourceInspectionProofs']=[p for p in inspections if source_inspection(p)]
    if not valid:
        phase=r.get('failurePhase');code=r.get('failureCode');out['failurePhase']=phase if phase in PHASES else 'native_or_preflight';out['failureCode']=code if type(code) is str and code in CODES and outcome!='success' else 'native_receipt_unverified';k=r.get('kernelFixtureFailureCode')
        if type(k) is str and k in KERNEL_FAILURE_CODES:out['kernelFixtureFailureCode']=k
        step=r.get('failureStep')
        if type(step) is str and step in STEPS:out['failureStep']=step
    return out,valid

def main():
    base=Path(os.environ['RUNNER_TEMP']).resolve(strict=True);root=Path(os.environ['REPORT_DIR']);commit=os.environ['GITHUB_SHA'];outcome=os.environ.get('NATIVE_OUTCOME','skipped')
    if root.parent.resolve(strict=True)!=base or root.is_symlink() or not re.fullmatch('native-profile-migration-[0-9]+-[0-9]+',root.name) or not re.fullmatch('[0-9a-f]{40}',commit):raise SystemExit('invalid private report root')
    root.mkdir(mode=0o700,exist_ok=True);path=root/'report.json';r={}
    try:
        if path.is_file() and not path.is_symlink() and path.stat().st_size<=128*1024:r=json.loads(path.read_text(encoding='utf-8'))
    except (OSError,ValueError,UnicodeError):pass
    result,valid=sanitize(r,commit,outcome);out=root/'sanitized-profile-receipt.json'
    with out.open('x',encoding='utf-8') as f:json.dump(result,f,ensure_ascii=False,indent=2,allow_nan=False);f.write('\n')
    if outcome=='success' and not valid:raise SystemExit('native profile migration receipt independently unverified')

if __name__=='__main__':main()
