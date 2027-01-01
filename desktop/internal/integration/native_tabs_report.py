"""Strictly export only fixed phase evidence for the isolated tabs test."""
import copy
import hashlib
import json
import os
from pathlib import Path
import sys

from website_appearance_report import TARGET
from native_tabs_gui import tab_shape, A, B, CODES

FAILURE_CODES = CODES | {'tabs_local_receipt_unconfirmed','tabs_lifecycle_or_fixture_unconfirmed'}

PHASES = ['single_profile_artifact_isolation_verified', 'start_single_profile',
          'owned_birth_and_lease_verified', 'loopback_fixture_bound', 'a_first_local_receipt',
          'a_selected_single_sibling', 'native_new_tab_key_dispatched', 'new_tab_selected_sibling',
          'b_local_receipt', 'b_selected_two_siblings',
          'two_sibling_tabs_b_selected_then_b_closed_a_selected',
          'a_selected_reload_fresh_receipt', 'normal_native_quit',
          'immutable_tree_and_single_profile_unchanged']
CLEANUP = ['owned_shutdown', 'isolation_postflight', 'profile_store_closed']


def validated(r, identity):
    if (not isinstance(r, dict) or set(r) - {'schema','status','identity','profilesMaximum','phases','failureCode'}
            or r['schema'] != 'ob-native-tabs-v2' or r['identity'] != identity
            or r['status'] not in ('incomplete','succeeded')
            or type(r['profilesMaximum']) is not int or r['profilesMaximum'] != 1):
        return None
    rows = r['phases']
    if not isinstance(rows, list) or len(rows) > len(PHASES+CLEANUP):
        return None
    for p in rows:
        if (not isinstance(p, dict) or set(p) != {'name','passed','durationMs'} or
                p['name'] not in PHASES+CLEANUP or type(p['passed']) is not bool or
                type(p['durationMs']) is not int or not 0 <= p['durationMs'] <= 300000):
            return None
    work = [p for p in rows if p['name'] in PHASES]
    cleanup = [p for p in rows if p['name'] in CLEANUP]
    names = [p['name'] for p in rows]
    if ([p['name'] for p in work] != PHASES[:len(work)] or
            [p['name'] for p in cleanup] != CLEANUP[:len(cleanup)] or
            rows != work+cleanup or any(not p['passed'] for p in work[:-1])):
        return None
    failed = any(not p['passed'] for p in rows)
    if failed != ('failureCode' in r) or (failed and r['failureCode'] not in FAILURE_CODES):
        return None
    if r['status'] == 'succeeded' and (names != PHASES+CLEANUP or failed):
        return None
    return r


def unique_object(pairs):
    result = {}
    for key,value in pairs:
        if key in result:
            raise ValueError('duplicate field')
        result[key] = value
    return result


def main():
    root = Path(os.environ['RUN_ROOT'])
    workspace = Path(os.environ['GITHUB_WORKSPACE']).resolve()
    if root.is_symlink() or root.parent.resolve() != workspace or root.resolve() != root or not root.name.startswith('ob-shared-generation-'):
        raise SystemExit('unexpected disposable root')
    binary = root/'bin'/'shared-generation.test'
    path = root/'reports'/'native-tabs.json'
    digest = result = None
    try:
        if not binary.parent.is_symlink() and not binary.is_symlink() and binary.is_file() and 0 < binary.stat().st_size <= 256*1024**2:
            with binary.open('rb') as f:
                digest = hashlib.file_digest(f,'sha256').hexdigest()
        if digest and not path.parent.is_symlink() and not path.is_symlink() and path.is_file() and path.stat().st_size <= 128*1024:
            with path.open(encoding='utf-8') as f:
                result = validated(json.load(f, object_pairs_hook=unique_object), {'commit':os.environ['GITHUB_SHA'],'testBinarySha256':digest,'target':TARGET})
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        result = None
    outcome = os.environ.get('TABS_OUTCOME','skipped')
    if outcome not in ('success','failure','cancelled','skipped'):
        outcome = 'unconfirmed'
    success = outcome == 'success' and result is not None and result['status'] == 'succeeded'
    export = {'schema':'ob-native-tabs-ci-v2','status':'succeeded' if success else 'incomplete','target':TARGET,
              'previewRequestedCommit':os.environ['GITHUB_SHA'],'testBinarySha256':digest,'nativeGate':outcome,'runtime':result,
              'limitations':['One exact pinned Linux amd64 beta; one fresh profile, two fixed localhost pages only.',
                             'No external websites, identity settings, performance or broad tab compatibility certification.']}
    out = root/'tabs-upload'
    out.mkdir(mode=0o700,parents=True)
    with (out/'native-tabs.json').open('x',encoding='utf-8') as f:
        json.dump(export,f,indent=2,allow_nan=False);f.write('\n')
    if not success:
        raise SystemExit('requested native tabs gate did not produce complete independent proof')


def self_test():
    identity = {'commit':'a'*40,'testBinarySha256':'b'*64,'target':TARGET}
    valid = {'schema':'ob-native-tabs-v2','status':'succeeded','identity':identity,'profilesMaximum':1,
             'phases':[{'name':n,'passed':True,'durationMs':1} for n in PHASES+CLEANUP]}
    assert validated(valid,identity) == valid
    for mutate in (lambda r:r.update(profilesMaximum=2),lambda r:r.update(rawPath='private'),
                   lambda r:r['phases'].pop(5),lambda r:r['phases'][6].update(passed=False),
                   lambda r:r['phases'][-1].update(passed=False),lambda r:r['identity'].update(commit='c'*40)):
        bad=copy.deepcopy(valid);mutate(bad);assert validated(bad,identity) is None
    partial=copy.deepcopy(valid)
    partial['status']='incomplete'
    partial['phases']=partial['phases'][:6]+partial['phases'][-3:]
    partial['phases'][5]['passed']=False
    partial['failureCode']='tabs_accessibility_tablist_count'
    assert validated(partial,identity)==partial
    partial['failureCode']='raw private UI'
    assert validated(partial,identity) is None
    assert tab_shape([(A,True)],'a')
    assert tab_shape([(A,False),('New Tab',True)],'new')
    assert tab_shape([(A,False),(B,True)],'b')
    for rows in ([(A,True),(B,True)],[(B,True),(A,False)],[(A,False),(B,False)],[(A,False),(A,True)],[(A,False),(B,True),('Other',False)]):
        assert not tab_shape(rows,'b')
    assert not tab_shape([(A,True),(B,False)],'a')
    assert not tab_shape([(A,False),(B,True)],'new')
    print('native tabs receipt and sibling-state contracts passed')


if __name__ == '__main__':
    if sys.argv[1:] == ['--self-test']:
        self_test()
    elif len(sys.argv) == 1:
        main()
    else:
        raise SystemExit('invalid argument')
