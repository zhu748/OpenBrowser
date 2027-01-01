"""Export only bounded native ordinary appearance phase and boolean observations."""
import hashlib
import json
import os
from pathlib import Path

PHASES = ['artifact_isolation_and_profiles_verified', 'start_a', 'start_b', 'peer_baseline', 'a_baseline',
          'a_native_dark_selection', 'a_dark', 'peer_after_dark', 'a_native_quit_dark', 'a_reopen_dark', 'a_dark_reopened',
          'a_native_light_selection', 'a_light', 'peer_after_light', 'a_native_quit_light', 'a_reopen_light',
          'a_light_reopened', 'peer_final', 'a_native_quit_final', 'b_native_quit_final', 'kernel_tree_and_profile_pins_unchanged']
CLEANUP = ['owned_shutdown', 'isolation_postflight', 'profile_store_closed']
OBS = ['peer_baseline', 'a_baseline', 'a_dark', 'peer_after_dark', 'a_dark_reopened', 'a_light', 'peer_after_light',
       'a_light_reopened', 'peer_final']
TARGET = {'kernel':'camoucat','tag':'v159.0-beta.54','os':'linux','arch':'amd64',
          'assetName':'camoucat-159.0-beta.54-lin.x86_64.zip','assetBytes':1736981392,
          'archiveSha256':'120c0be0073fb6918fd4af8b0c643cc43454146e39546c59b9b2ae41881e4336',
          'treeSha256':'714a52225b64f06c3728dca4e7ca0ce5fcfe737cb531b58f3f4852d1f2b2ef22','testOnlyPrerelease':True}


def validated(r, identity):
    if set(r)-{'failureCode'} != {'schema','status','identity','phases','observations'} or r['schema'] != 'ob-native-website-appearance-v1' or r['identity'] != identity or r['status'] not in ('incomplete','succeeded'):
        return None
    codes={'exact_window_unavailable','window_focus_unconfirmed','website_appearance_disabled','website_appearance_action_unconfirmed','website_appearance_action_failed','website_appearance_selection_unconfirmed','website_appearance_ui_unconfirmed','native_gui_unconfirmed','local website appearance receipt unconfirmed','requested website appearance not observed','normal native quit unconfirmed','prerequisite_or_lifecycle_unconfirmed'}
    if 'failureCode' in r and r['failureCode'] not in codes: return None
    if r['status']=='succeeded' and 'failureCode' in r: return None
    phases = r['phases']; observations = r['observations']
    if not isinstance(phases,list) or len(phases)>len(PHASES+CLEANUP) or not isinstance(observations,dict) or set(observations)-set(OBS):
        return None
    names=[]
    for p in phases:
        if set(p)!={'name','passed','durationMs'} or p['name'] not in PHASES+CLEANUP or type(p['passed']) is not bool or type(p['durationMs']) is not int or not 0<=p['durationMs']<=360000:
            return None
        names.append(p['name'])
    work=[n for n in names if n in PHASES]; cleanup=[n for n in names if n in CLEANUP]
    if work!=PHASES[:len(work)] or cleanup!=CLEANUP[:len(cleanup)] or names!=work+cleanup:
        return None
    if any(not p['passed'] for p in phases[:max(0,len(work)-1)]):
        return None
    for n,v in observations.items():
        if n not in names or set(v)!={'dark','light'} or type(v['dark']) is not bool or type(v['light']) is not bool or v['dark']==v['light']:
            return None
    if r['status']=='succeeded':
        if names!=PHASES+CLEANUP or any(not p['passed'] for p in phases) or set(observations)!=set(OBS):
            return None
        if any(observations[n]!={'dark':True,'light':False} for n in ('a_dark','a_dark_reopened')) or any(observations[n]!={'dark':False,'light':True} for n in ('a_light','a_light_reopened')) or any(observations[n]!=observations['peer_baseline'] for n in ('peer_after_dark','peer_after_light','peer_final')):
            return None
    return r


def cleanup_confirmed(result, outcome):
    # Only a validated, actually entered mode with a consistent outcome can
    # prove its ordered, complete cleanup. Missing or false phases deny reuse.
    if result is None or outcome not in ('success','failure'):
        return False
    if (outcome=='success') != (result['status']=='succeeded'):
        return False
    phases=result['phases']
    # An entered mode must have positively established its fresh isolation,
    # exact artifact and profile prerequisites, even if its UI later failed.
    if not phases or phases[0]['name']!=PHASES[0] or phases[0]['passed'] is not True:
        return False
    if outcome=='failure' and ('failureCode' not in result or not any(p['name'] in PHASES and p['passed'] is False for p in phases)):
        return False
    return len(phases)>=len(CLEANUP)+1 and [p['name'] for p in phases[-len(CLEANUP):]]==CLEANUP and all(p['passed'] is True for p in phases[-len(CLEANUP):])


def main():
    root=Path(os.environ['RUN_ROOT']); workspace=Path(os.environ['GITHUB_WORKSPACE']).resolve()
    if root.is_symlink() or root.parent.resolve()!=workspace or root.resolve()!=root or not root.name.startswith('ob-shared-generation-'):
        raise SystemExit('unexpected disposable root')
    binary=root/'bin'/'shared-generation.test'; path=root/'reports'/'website-appearance.json'; digest=None; result=None
    try:
        if not binary.parent.is_symlink() and not binary.is_symlink() and binary.is_file() and 0<binary.stat().st_size<=256*1024**2:
            with binary.open('rb') as f: digest=hashlib.file_digest(f,'sha256').hexdigest()
        if digest and not path.parent.is_symlink() and not path.is_symlink() and path.is_file() and path.stat().st_size<=128*1024:
            with path.open(encoding='utf-8') as f:
                result=validated(json.load(f),{'commit':os.environ['GITHUB_SHA'],'testBinarySha256':digest,'target':TARGET})
    except (OSError,ValueError,TypeError,KeyError,AttributeError):
        result=None
    outcome=os.environ.get('APPEARANCE_OUTCOME','skipped')
    if outcome not in ('success','failure','cancelled','skipped'): outcome='unconfirmed'
    success=outcome=='success' and result is not None and result['status']=='succeeded'
    confirmed=cleanup_confirmed(result,outcome)
    export={'schema':'ob-native-website-appearance-ci-v1','status':'succeeded' if success else 'incomplete','target':TARGET,
            'previewRequestedCommit':os.environ['GITHUB_SHA'],'testBinarySha256':digest,'nativeGate':outcome,'cleanupConfirmed':confirmed,'runtime':result,
            'limitations':['Ordinary browser-native Website appearance only; no external pages, profile data reads, privacy setting changes or identity modifications.','Only exact pinned Linux amd64 test beta; not a general adapter capability.']}
    out=root/'appearance-upload';out.mkdir(mode=0o700,parents=True)
    with (out/'website-appearance.json').open('x',encoding='utf-8') as f: json.dump(export,f,indent=2,allow_nan=False);f.write('\n')
    if outcome=='success' and not success: raise SystemExit('native gate returned success without complete validated receipt')
    if os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'],'a',encoding='utf-8') as f: f.write('cleanupConfirmed='+str(confirmed).lower()+'\n')

if __name__=='__main__': main()
