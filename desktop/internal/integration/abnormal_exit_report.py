"""Export only fixed controlled abnormal-exit phase evidence; no pid/path/data."""
import hashlib
import json
import os
from pathlib import Path
import sys

from website_appearance_report import TARGET

PHASES = ['single_profile_artifact_isolation_verified', 'start_first',
          'leader_pidfds_birth_ancestry_lease_verified', 'initial_owned_browser_live',
          'controlled_single_leader_pidfd_sigkill', 'manager_observed_unexpected_signal_and_confirmed_tree_lease_cleanup',
          'reopen_same_verified_profile', 'reopened_owned_browser_live', 'normal_stop_reopened_browser',
          'immutable_tree_and_single_profile_unchanged']
CLEANUP = ['owned_shutdown', 'isolation_postflight', 'profile_store_closed']


def validated(r, identity):
    if set(r) != {'schema','status','identity','phases','profilesMaximum','controlledLeaderSignal','observedUnexpectedExit'} or r['schema'] != 'ob-native-abnormal-exit-v1' or r['identity'] != identity or r['status'] not in ('incomplete','succeeded'):
        return None
    if type(r['profilesMaximum']) is not int or r['profilesMaximum'] != 1 or r['controlledLeaderSignal'] not in ('','SIGKILL') or type(r['observedUnexpectedExit']) is not bool:
        return None
    phases=r['phases']
    if not isinstance(phases,list) or len(phases)>len(PHASES+CLEANUP): return None
    names=[]; passed={}; durations={}
    for p in phases:
        if set(p)!={'name','passed','durationMs'} or p['name'] not in PHASES+CLEANUP or type(p['passed']) is not bool or type(p['durationMs']) is not int or not 0<=p['durationMs']<=240000: return None
        names.append(p['name']);passed[p['name']]=p['passed'];durations[p['name']]=p['durationMs']
    work=[n for n in names if n in PHASES];cleanup=[n for n in names if n in CLEANUP]
    if work!=PHASES[:len(work)] or cleanup!=CLEANUP[:len(cleanup)] or names!=work+cleanup: return None
    # No later action may occur after a failed work phase. Cleanup is separate.
    if any(not passed[n] for n in work[:-1]): return None
    injected=passed.get('controlled_single_leader_pidfd_sigkill',False)
    observed=passed.get('manager_observed_unexpected_signal_and_confirmed_tree_lease_cleanup',False)
    if (r['controlledLeaderSignal']=='SIGKILL')!=injected or r['observedUnexpectedExit']!=observed or (observed and not injected): return None
    if r['status']=='succeeded':
        if names!=PHASES+CLEANUP or any(not p['passed'] for p in phases) or not injected or not observed: return None
        if any(durations[n]<7000 for n in ('initial_owned_browser_live','reopened_owned_browser_live')): return None
    return r


def main():
    root=Path(os.environ['RUN_ROOT']); workspace=Path(os.environ['GITHUB_WORKSPACE']).resolve()
    if root.is_symlink() or root.parent.resolve()!=workspace or root.resolve()!=root or not root.name.startswith('ob-shared-generation-'): raise SystemExit('unexpected disposable root')
    binary=root/'bin'/'shared-generation.test';path=root/'reports'/'abnormal-exit.json';digest=None;result=None
    try:
        if not binary.parent.is_symlink() and not binary.is_symlink() and binary.is_file() and 0<binary.stat().st_size<=256*1024**2:
            with binary.open('rb') as f:digest=hashlib.file_digest(f,'sha256').hexdigest()
        if digest and not path.parent.is_symlink() and not path.is_symlink() and path.is_file() and path.stat().st_size<=128*1024:
            with path.open(encoding='utf-8') as f:result=validated(json.load(f),{'commit':os.environ['GITHUB_SHA'],'testBinarySha256':digest,'target':TARGET})
    except (OSError,ValueError,TypeError,KeyError,AttributeError): result=None
    outcome=os.environ.get('ABNORMAL_EXIT_OUTCOME','skipped')
    if outcome not in ('success','failure','cancelled','skipped'): outcome='unconfirmed'
    success=outcome=='success' and result is not None and result['status']=='succeeded'
    export={'schema':'ob-native-abnormal-exit-ci-v1','status':'succeeded' if success else 'incomplete','target':TARGET,
            'previewRequestedCommit':os.environ['GITHUB_SHA'],'testBinarySha256':digest,'nativeGate':outcome,'runtime':result,
            'limitations':['One deliberate SIGKILL to a strictly verified owned browser leader pidfd, not random product crash or app host crash.',
                           'Manager watchdog cleanup/lease and same single profile reopen only; no browser content, data integrity or product stability certification.',
                           'Only exact pinned Linux amd64 test beta, no external network or arbitrary signal target.']}
    out=root/'abnormal-exit-upload';out.mkdir(mode=0o700,parents=True)
    with (out/'abnormal-exit.json').open('x',encoding='utf-8') as f:json.dump(export,f,indent=2,allow_nan=False);f.write('\n')
    if outcome=='success' and not success: raise SystemExit('native gate returned success without complete validated receipt')


def self_test():
    import copy
    identity={'commit':'a'*40,'testBinarySha256':'b'*64,'target':TARGET}
    valid={'schema':'ob-native-abnormal-exit-v1','status':'succeeded','identity':identity,'profilesMaximum':1,'controlledLeaderSignal':'SIGKILL','observedUnexpectedExit':True,
           'phases':[{'name':n,'passed':True,'durationMs':7000} for n in PHASES+CLEANUP]}
    assert validated(valid,identity)==valid
    for mutate in (lambda r:r.update(profilesMaximum=2), lambda r:r.update(rawPID=123), lambda r:r.update(controlledLeaderSignal='SIGTERM'), lambda r:r.update(observedUnexpectedExit=False), lambda r:r['phases'][2].update(passed=False), lambda r:r['phases'][3].update(durationMs=1), lambda r:r['phases'].pop(4)):
        bad=copy.deepcopy(valid);mutate(bad);assert validated(bad,identity) is None
    incomplete=copy.deepcopy(valid);incomplete.update(status='incomplete',controlledLeaderSignal='',observedUnexpectedExit=False);incomplete['phases']=incomplete['phases'][:3]+incomplete['phases'][-3:];incomplete['phases'][2]['passed']=False
    assert validated(incomplete,identity)==incomplete
    incomplete['controlledLeaderSignal']='SIGKILL';assert validated(incomplete,identity) is None
    print('abnormal-exit receipt positive/negative contracts passed')

if __name__=='__main__':
    if sys.argv[1:]==['--self-test']: self_test()
    elif len(sys.argv)==1: main()
    else: raise SystemExit('invalid argument')
