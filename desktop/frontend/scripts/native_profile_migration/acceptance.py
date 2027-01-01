"""Separate one-profile native migration acceptance: fixed synthetic scope only."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import time

HERE=Path(__file__).resolve().parent
GROUP=HERE.parent/'native_migration'
sys.path.insert(0,str(GROUP))
spec=importlib.util.spec_from_file_location('group_native_acceptance',GROUP/'acceptance.py')
group=importlib.util.module_from_spec(spec);spec.loader.exec_module(group)
from policy import GateError,require,SNAPSHOT_TITLE,SNAPSHOT_CONSENT,capture_private_home
from source_inspection import source_proof,wait_source_submit,LABEL as SOURCE_SUBMIT_LABEL,ROLES as SOURCE_SUBMIT_ROLES,ACTIONS as SOURCE_SUBMIT_ACTIONS

TAG='158.0.8127.107'
ARCHIVE='c2a1f0aae7e04b66a9e3603275399a15c56fc701658fd9a563e0e075c8050963'
TREE='c296e527fd6a53647aa75ab3c13acc7d7225f883c63f7265e367e7388b2c750d'
ASSET_BYTES=167293320
KERNEL='fingerprint-chromium'
NAME='Synthetic preview profile'
OLD_NAME='Synthetic profile'
SOURCE_OPTION='1 · p1 · Synthetic profile'
SOURCE_KEY=hashlib.sha256(b'openbrowser-legacy-profile-id-v1\0p1').hexdigest()
HASH=re.compile(r'[0-9a-f]{64}'); ID=re.compile(r'[0-9a-f]{32}')
PREVIEW=Path('config/OpenBrowser-Migration-Preview')
PHASES=('native_prerequisites','synthetic_snapshot_and_stage','exact_official_installed_generation','initial_empty_preview','native_snapshot_readonly_review','first_exact_mapping_and_cancel_no_write','second_exact_mapping_and_explicit_create','new_empty_profile_and_ledger_readback','first_orderly_shutdown_and_store_proof','native_reopen_same_private_config','reopened_native_snapshot_and_prior_mapping','second_orderly_shutdown_and_source_tree_proof')
CODES=group.CODES|{'exact_kernel_fixture_unconfirmed','profile_native_select_unconfirmed','profile_native_text_unconfirmed','profile_review_unconfirmed','profile_cancel_changed_store','profile_ledger_unconfirmed','profile_data_not_empty','profile_process_observed','profile_prior_mapping_unconfirmed','profile_owned_frame_unconfirmed','profile_store_changed','profile_source_option_unconfirmed','profile_source_submit_observation_bound','profile_source_submit_changed','profile_source_submit_action_unconfirmed','profile_source_submit_not_found','profile_source_submit_not_showing','profile_source_submit_not_enabled','profile_source_submit_timeout'}
KERNEL_FAILURE_CODES={'host_or_mode_unconfirmed','private_fixture_unconfirmed','capacity_unconfirmed','catalog_rate_limited','catalog_canceled','catalog_deadline','catalog_transport','catalog_http_unauthorized','catalog_http_forbidden','catalog_http_not_found','catalog_http_client_error','catalog_http_server_error','catalog_http_unexpected_status','catalog_metadata_read','catalog_metadata_too_large','catalog_metadata_json','catalog_metadata_shape','catalog_pagination_limit','catalog_unclassified','exact_official_release_unconfirmed','private_cache_unconfirmed','private_store_unconfirmed','official_install_unconfirmed','exact_tree_unconfirmed','executable_identity_unconfirmed','inventory_unconfirmed'}
STEPS=frozenset(('project_navigation','project_rows','profile_navigation','profile_empty_marker','migration_navigation','snapshot_consent','owned_snapshot_chooser','snapshot_readonly_markers','source_row_selection','inspect_previous_mapping','new_name_input','explicit_ungrouped','exact_family_selection','exact_generation_selection','review_exact_mapping','review_digest_readback','unconfirmed_create_disabled','cancel_review','explicit_empty_profile_consent','create_empty_profile','new_profile_readback','reopened_prior_mapping'))


def compact(value):return json.dumps(value,ensure_ascii=False,separators=(',',':')).encode('utf-8')

def expected_draft():return {'name':NAME,'groupId':'','family':'chromium','version':TAG,'kernelDigest':ARCHIVE}

def expected_review(source,plan):
    target={'name':NAME,'groupId':'','groupName':'','groupRevision':0,'family':'chromium','kernel':KERNEL,'tag':TAG,'sha256':ARCHIVE,'treeSHA256':TREE,'prereleaseKnown':True,'prerelease':False,'acceptPrerelease':False}
    r={'ticket':'','reviewSHA256':'','sourceSHA256':source,'planSHA256':plan,'sourceRow':'1','legacyId':'p1','sourceName':OLD_NAME,'familyHint':'chromium','versionRequest':'unverified_label','versionHint':'158.0.0.1','legacyGroupId':'ga','groupLink':'linked','target':target}
    return hashlib.sha256(compact(r)).hexdigest()


def validated_kernel_receipt(value,mode):
    return type(value) is dict and value=={'schema':'ob-native-profile-kernel-fixture-v1','status':'verified','mode':mode,'kernel':KERNEL,'tag':TAG,'archiveSHA256':ARCHIVE,'treeSHA256':TREE,'assetBytes':ASSET_BYTES,'verifiedInventoryCount':1,'browserLaunch':False}


def private_dir(p):
    info=p.lstat();require(stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid() and stat.S_IMODE(info.st_mode)==0o700 and p.resolve(strict=True)==p,'unsafe_fixture_file');return (info.st_dev,info.st_ino)


def verify_profile_json(value,source,plan,review):
    require(type(value) is dict and set(value)=={'schema','groups','profiles','retiredDataDirs','profileImports','previewNumberHighWater'} and value['schema']==2 and value['groups']=={} and value['retiredDataDirs']=={} and type(value['previewNumberHighWater']) is int and value['previewNumberHighWater']==1,'profile_ledger_unconfirmed')
    profiles=value['profiles'];require(type(profiles) is dict and len(profiles)==1,'profile_ledger_unconfirmed')
    pid,p=next(iter(profiles.items()));require(isinstance(pid,str) and ID.fullmatch(pid) and type(p) is dict,'profile_ledger_unconfirmed')
    did=p.get('dataDirId');require(isinstance(did,str) and ID.fullmatch(did) and did!=pid,'profile_ledger_unconfirmed')
    require(p=={'id':pid,**expected_draft(),'dataDirId':did,'revision':1,'previewNumber':1} and type(p['revision']) is int and type(p['previewNumber']) is int,'profile_ledger_unconfirmed')
    draft=hashlib.sha256(b'openbrowser-preview-import-profile-draft-v1\0'+compact(expected_draft())).hexdigest()
    proof={'sourceSHA256':source,'planSHA256':plan,'sourceRow':'1','reviewSHA256':review,'targetTreeSHA256':TREE,'targetProfileID':pid,'initialDataDirID':did,'initialDraftSHA256':draft,'targetGroupRevision':0,'previewNumber':1}
    require(value['profileImports']=={SOURCE_KEY:proof},'profile_ledger_unconfirmed')
    return pid,did


def verify_store(tmp,source,plan,review,expected=None):
    path=tmp/group.STORE_REL;raw=group.file_bytes(path);pid,did=verify_profile_json(group.unique_json(raw),source,plan,review)
    data_root=tmp/PREVIEW/'profiles'/'browser-data';private_dir(data_root)
    require({p.name for p in data_root.iterdir()}=={did},'profile_data_not_empty')
    directory=data_root/did;directory_id=private_dir(directory);require(not any(directory.iterdir()),'profile_data_not_empty')
    observed=(pid,did,directory_id,group.sha(raw))
    if expected is not None:require(observed==expected,'profile_store_changed')
    return observed


def verify_empty_store(tmp):
    path=tmp/group.STORE_REL;raw=group.file_bytes(path);value=group.unique_json(raw)
    require(value=={'schema':2,'groups':{},'profiles':{},'retiredDataDirs':{}},'unexpected_initial_store')
    data=tmp/PREVIEW/'profiles'/'browser-data';private_dir(data);require(not any(data.iterdir()),'profile_data_not_empty')
    return group.sha(raw)


def verify_no_browser_process(session,tmp):
    # Bounded inspection of this app's own descendants only; never enumerate
    # the host's process list, signal a process, or emit command/path data.
    from native_ui import wait
    require(session.proc.poll() is None,'profile_owned_frame_unconfirmed')
    kernel=tmp/PREVIEW/'kernels'/'versions'/(KERNEL+'-'+ARCHIVE)
    # Actual executable path verified by the fixture. No launch is requested;
    # inspect descendant executable paths for this exact generation and the
    # supervisor private watchdog sentinel, without retaining/logging values.
    app_exe=Path(os.readlink(Path('/proc')/str(session.proc.pid)/'exe'))
    todo=[(session.proc.pid,None)];seen=set()
    while todo:
        pid,expected_parent=todo.pop()
        if pid in seen:continue
        seen.add(pid);require(len(seen)<=128,'profile_process_observed')
        base=Path('/proc')/str(pid)
        try:
            if base.stat().st_uid!=os.getuid():raise GateError('profile_process_observed')
            if expected_parent is not None:
                # Reject a reused/reparented numeric PID before inspecting
                # its executable or descendants. Only owned lineage is read.
                fd=os.open(base/'stat',os.O_RDONLY|os.O_NOFOLLOW)
                with os.fdopen(fd,'rb') as f:raw=f.read(8193)
                end=raw.rfind(b')');fields=raw[end+1:].split()
                require(len(raw)<=8192 and end>0 and len(fields)>1 and fields[1].isdigit() and int(fields[1])==expected_parent,'profile_process_observed')
            if pid!=session.proc.pid:
                exe=Path(os.readlink(base/'exe'))
                # A watchdog is another instance of the exact app binary.
                # No command-line strings or browser content are read.
                require(kernel not in exe.parents and exe!=app_exe,'profile_process_observed')
            tasks=list((base/'task').iterdir());require(len(tasks)<=256,'profile_process_observed')
            for task in tasks:
                fd=os.open(task/'children',os.O_RDONLY|os.O_NOFOLLOW)
                with os.fdopen(fd,'rb') as f:raw=f.read(4097)
                require(len(raw)<=4096,'profile_process_observed')
                for item in raw.split():
                    require(item.isdigit() and int(item)>1,'profile_process_observed');todo.append((int(item),pid))
        except FileNotFoundError:
            # A transient WebKit child may exit between enumerating and
            # observing it. No unknown persistent identity gets accepted.
            if pid==session.proc.pid:raise GateError('profile_owned_frame_unconfirmed')
        except PermissionError:raise GateError('profile_process_observed')


class Receipt(group.Receipt):
    def __init__(self,path,commit):
        self.path=path;self.index=0;self.started=None;self.phase_name=None
        self.value={'schema':'ob-native-profile-migration-v1','commit':commit,'status':'incomplete','phases':[],
                    'scope':'one reviewed active synthetic name into new empty preview profile only',
                    'limits':['Exact official stable Chromium Linux amd64 installed and verified; no browser launch requested, no user data, no full legacy migration.', 'Private X11/DBus/HOME; only synthetic SQLite and preview store. Network namespace not asserted.', 'Owned app process observations and empty browser directory do not certify unrelated host processes.']};self.write()
    def start(self,name):
        require(self.index<len(PHASES) and PHASES[self.index]==name,'unexpected_native_error');self.phase_name=name;self.started=time.monotonic();self.value['currentPhase']=name;self.write()
    def passed(self):
        require(self.index==len(PHASES),'unexpected_native_error');self.value['status']='succeeded';self.write()
    def fail(self,error):
        code=str(error) if isinstance(error,GateError) and str(error) in CODES else 'unexpected_native_error'
        if self.phase_name:self.value['phases'].append({'name':self.phase_name,'passed':False,'durationMs':int((time.monotonic()-self.started)*1000)})
        self.value.pop('currentPhase',None);self.value['failurePhase']=self.phase_name or 'startup_or_cleanup'
        if 'currentStep' in self.value:self.value['failureStep']=self.value.pop('currentStep')
        self.value['failureCode']=code;self.write()


def prepare_kernel(fixture,tmp,env,mode,receipt):
    child={**env,'RUNNER_TEMP':str(tmp.parent),'RUNNER_ENVIRONMENT':'github-hosted','GITHUB_ACTIONS':'true'}
    result=subprocess.run([str(fixture),mode],env=child,cwd=tmp/'work',timeout=660 if mode=='install' else 90,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,check=False)
    require(0<len(result.stdout)<=16384,'exact_kernel_fixture_unconfirmed')
    value=group.unique_json(result.stdout)
    if result.returncode!=0 or not validated_kernel_receipt(value,mode):
        if type(value) is dict and value.get('schema')=='ob-native-profile-kernel-fixture-v1' and value.get('status')=='incomplete' and type(value.get('failureCode')) is str and value['failureCode'] in KERNEL_FAILURE_CODES:
            receipt.value['kernelFixtureFailureCode']=value['failureCode']
        raise GateError('exact_kernel_fixture_unconfirmed')
    return value


def frame_guard(ui):
    from native_ui import output
    from linux_native import TITLE
    require(ui.process.poll() is None,'profile_owned_frame_unconfirmed')
    ids=output(['xdotool','search','--onlyvisible','--all','--pid',str(ui.process.pid),'--name','^'+re.escape(TITLE)+'$']).split()
    require(ids==[str(ui.xid).encode()] and int(output(['xdotool','getactivewindow']).strip())==ui.xid and ui.app_node() is not None and ui.frame.get_process_id()==ui.process.pid,'profile_owned_frame_unconfirmed')


def exact_option(container,expected,pid):
    from native_ui import Atspi,walk,state,text_equals
    roles={getattr(Atspi.Role,n,None) for n in ('MENU_ITEM','LIST_ITEM','OPTION')}-{None}
    # WebKit form controls may have a renderer process ID rather than the
    # Wails frame's ID. Only descendants of the independently owned exact
    # combo are traversed; never search the global desktop for an option.
    local=list(walk(container,150))
    options=[n for n in local if n.get_role() in roles and state(n,'ENABLED') and state(n,'SENSITIVE') and text_equals(n,expected)]
    require(len(options)<=1,'profile_native_select_unconfirmed')
    if not options:return None
    opt=options[0];parent=opt.get_parent()
    require(parent is not None and parent in local,'profile_native_select_unconfirmed')
    sel=parent.get_selection_iface();index=opt.get_index_in_parent()
    if sel is None or not 0<=index<parent.get_child_count() or parent.get_child_at_index(index)!=opt:return None
    return opt,parent,sel,index


def choose_combo(ui,label,expected):
    from native_ui import Atspi,wait,describe,text_equals
    # Only fixed calls below, no generic caller inputs or alternative keys.
    allowed={'选择已审核源记录':SOURCE_OPTION,'新分组':'不分组','浏览器系列':'Chromium','精确的已安装版本':TAG+' · '+ARCHIVE[:16]}
    require(allowed.get(label)==expected,'profile_native_select_unconfirmed')
    frame_guard(ui);control=ui.get_control(label,{'combo-box'})
    def observe():
        frame_guard(ui);pair=ui.find_control(label,{'combo-box'})
        require(pair is not None and pair[0]==control and pair[1].enabled and pair[1].showing,'profile_native_select_unconfirmed')
        return exact_option(pair[0],expected,ui.process.pid)
    found=observe()
    if found is None:
        # One documented native combo action may expose its own option list.
        ui.invoke(control,label,{'combo-box'},approved_actions=('click','press','activate'),allow_unnamed=False)
        found=wait(observe,'profile_native_select_unconfirmed',5)
    fresh=observe();require(fresh is not None and fresh[0]==found[0] and fresh[1]==found[1] and fresh[3]==found[3],'profile_native_select_unconfirmed')
    opt,parent,selection,index=fresh
    require(not Atspi.Selection.is_child_selected(selection,index),'profile_native_select_unconfirmed')
    require(bool(Atspi.Selection.select_child(selection,index)),'profile_native_select_unconfirmed')
    def selected():
        row=observe()
        if row is None:return False
        require(row[0]==opt and row[1]==parent and row[3]==index,'profile_native_select_unconfirmed')
        s=row[2]
        return Atspi.Selection.get_n_selected_children(s)==1 and Atspi.Selection.is_child_selected(s,index) and Atspi.Selection.get_selected_child(s,0)==row[0] and text_equals(row[0],expected)
    wait(selected,'profile_native_select_unconfirmed',5)
    return selected


def inspect_source(ui,receipt):
    # Record the one actual choice and independently re-observe it at every
    # bounded button readiness observation. No second selection/action retry.
    proof=source_proof();receipt.value.setdefault('sourceInspectionProofs',[]).append(proof)
    receipt.step('source_row_selection');selected=choose_combo(ui,'选择已审核源记录',SOURCE_OPTION)
    proof['sourceOptionExact']=True;proof['sourceSelectionReadback']=True
    receipt.step('inspect_previous_mapping')
    def observe():
        try:ok=bool(selected())
        except GateError:ok=False
        proof['sourceSelectionReadback']=ok
        require(ok,'profile_source_option_unconfirmed')
        frame_guard(ui)
        return ui.find_control(SOURCE_SUBMIT_LABEL,SOURCE_SUBMIT_ROLES)
    def reveal(pair):
        # Same exact accessible control from owned fresh observation only.
        ui.reveal(pair[0])
    def invoke(pair):
        receipt.write()
        ui.invoke(pair[0],SOURCE_SUBMIT_LABEL,SOURCE_SUBMIT_ROLES,approved_actions=SOURCE_SUBMIT_ACTIONS,observed=pair[1])
    wait_source_submit(observe,reveal,invoke,proof)
    receipt.write()


def set_name(ui):
    from native_ui import Atspi,describe,text_equals,wait
    frame_guard(ui);node=ui.get_control('新名称',{'entry','text'});c=describe(node,actions=False)
    require(c.showing and c.enabled and c.editable,'profile_native_text_unconfirmed')
    text=node.get_text_iface();edit=node.get_editable_text_iface();require(text is not None and edit is not None and Atspi.Text.get_character_count(text)==0,'profile_native_text_unconfirmed')
    require(bool(Atspi.EditableText.set_text_contents(edit,NAME)),'profile_native_text_unconfirmed')
    def readback():
        frame_guard(ui);pair=ui.find_control('新名称',{'entry','text'});return pair is not None and pair[0]==node and pair[1].editable and pair[1].enabled and pair[1].showing and bool(pair[0].get_text_iface()) and Atspi.Text.get_character_count(pair[0].get_text_iface())==len(NAME) and Atspi.Text.get_text(pair[0].get_text_iface(),0,len(NAME))==NAME
    wait(readback,'profile_native_text_unconfirmed',5)


def snapshot_review(ui,snapshot,home_proof,verify_sources,source,plan,receipt):
    from native_ui import wait
    receipt.step('migration_navigation');ui.open_workspace_entry(wait,'旧版数据迁移预检','迁移预演');receipt.step('snapshot_consent');ui.require_disabled('选择快照并预检');ui.check_product(SNAPSHOT_CONSENT);ui.click_product('选择快照并预检')
    receipt.step('owned_snapshot_chooser');proof=ui.choose_directory(SNAPSHOT_TITLE,snapshot,home_proof,verify_sources)
    receipt.step('snapshot_readonly_markers');ui.require_text('已生成只读审核计划');ui.require_text(source);ui.require_text(plan);ui.require_text('从已审核名称创建一个全新空环境')
    return proof


def map_and_review(ui,source,plan,receipt):
    inspect_source(ui,receipt);ui.require_text('选择全新空环境的配置')
    receipt.step('new_name_input');set_name(ui)
    receipt.step('explicit_ungrouped');choose_combo(ui,'新分组','不分组')
    receipt.step('exact_family_selection');choose_combo(ui,'浏览器系列','Chromium')
    receipt.step('exact_generation_selection');choose_combo(ui,'精确的已安装版本',TAG+' · '+ARCHIVE[:16]);ui.require_text(ARCHIVE)
    receipt.step('review_exact_mapping');ui.click_product('审核精确映射');ui.require_text('审核一个全新空环境');ui.require_text(NAME);ui.require_text(TREE);ui.require_text(ARCHIVE)
    receipt.step('review_digest_readback');ui.require_text(expected_review(source,plan))
    receipt.step('unconfirmed_create_disabled');ui.require_disabled('创建一个全新空环境')


def run(args,receipt):
    session=None;tmp=None
    try:
        receipt.start('native_prerequisites')
        require(sys.platform=='linux' and os.getuid()!=0 and os.uname().machine=='x86_64' and os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted' and os.environ.get('GITHUB_ACTIONS')=='true' and bool(os.environ.get('DISPLAY')) and bool(os.environ.get('DBUS_SESSION_BUS_ADDRESS')),'native_host_unavailable')
        from capture import git
        from native_ui import wait
        from evidence import PAGES
        require(git('rev-parse','HEAD')==receipt.value['commit'] and not git('status','--porcelain'),'unexpected_checkout')
        app,fixture,cli,kernel_fixture=(p.resolve(strict=True) for p in (args.app,args.fixture,args.cli,args.kernel_fixture))
        receipt.value.update(appSha256=group.artifact_hash(app),settingsFixtureSHA256=group.artifact_hash(fixture),cliSHA256=group.artifact_hash(cli),kernelFixtureSHA256=group.artifact_hash(kernel_fixture))
        base=Path(os.environ['RUNNER_TEMP']).resolve(strict=True);tmp=Path(tempfile.mkdtemp(prefix='ob-profile-migration-',dir=base)).resolve(strict=True);private_dir(tmp);require(tmp.parent==base,'private_workspace_required');env=group.env_for(tmp);receipt.end()
        receipt.start('synthetic_snapshot_and_stage');snapshot,stage,origin,names,source,plan,manifest=group.prep_synthetic(cli,tmp,env)
        verified=group.safe_cli(cli,['verify','--snapshot',str(snapshot),'--expect-sha256',source,'--confirm-private-snapshot'],env,tmp/'work');require(verified.get('summary',{}).get('profileCandidates')==1 and verified.get('planSha256')==plan,'snapshot_receipt_invalid')
        home=tmp/'home';marker=home/('ob-home-proof-'+secrets.token_hex(16));marker.mkdir(mode=0o700);home_proof=capture_private_home(home,marker)
        def verify_sources():
            for p,before in origin.items():require(group.sha(group.file_bytes(p))==before,'fixture_source_changed')
            require({p.name for p in snapshot.iterdir()}=={group.SNAPSHOT_FILE} and {p.name for p in stage.iterdir()}=={group.STAGE_FILE} and {p.name for p in (home/'frozen-source').iterdir()}=={group.LEGACY_DB},'fixture_source_changed')
        receipt.value.update(sourceSHA256=source,planSHA256=plan,syntheticSourceFileCount=len(origin));subprocess.run([str(fixture),str(tmp/'config'),'light'],env=env,cwd=tmp/'work',check=True,timeout=30,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);receipt.end()
        receipt.start('exact_official_installed_generation');receipt.value['kernelInstall']=prepare_kernel(kernel_fixture,tmp,env,'install',receipt);receipt.end()
        receipt.start('initial_empty_preview');session=group.Session(app,tmp,env);ui=session.ui;ui.require_text('Fingerprint Chromium '+TAG);group.pages(ui,True,receipt);initial=verify_empty_store(tmp);verify_no_browser_process(session,tmp);receipt.end()
        receipt.start('native_snapshot_readonly_review');receipt.value['chooserSelectionProofs']=[snapshot_review(ui,snapshot,home_proof,verify_sources,source,plan,receipt)];require(verify_empty_store(tmp)==initial,'premature_metadata_write');receipt.end()
        receipt.start('first_exact_mapping_and_cancel_no_write');map_and_review(ui,source,plan,receipt);require(verify_empty_store(tmp)==initial,'premature_metadata_write');receipt.step('cancel_review');ui.click_product('放弃环境审核');ui.require_status('已放弃审核，未请求创建环境。');require(verify_empty_store(tmp)==initial,'profile_cancel_changed_store');verify_no_browser_process(session,tmp);receipt.value['cancelNoWriteConfirmed']=True;receipt.end()
        receipt.start('second_exact_mapping_and_explicit_create');ui.click_product('开始新的环境审核');map_and_review(ui,source,plan,receipt);require(verify_empty_store(tmp)==initial,'premature_metadata_write');receipt.step('explicit_empty_profile_consent');ui.check_product('我确认仅创建一个全新空环境，不导入其浏览器数据，也不启动环境。');receipt.step('create_empty_profile');ui.click_product('创建一个全新空环境');ui.require_status('已核实全新空环境');receipt.end()
        receipt.start('new_empty_profile_and_ledger_readback');receipt.step('new_profile_readback');review=expected_review(source,plan);first=verify_store(tmp,source,plan,review);ui.require_text(first[0]);ui.require_text('#1');verify_no_browser_process(session,tmp);wait(lambda:ui.button(PAGES['profiles'][1]),'profile_navigation_missing');ui.require_text(NAME);ui.require_text('未观测到进程');verify_no_browser_process(session,tmp);verify_sources();receipt.value.update(reviewSHA256=review,firstStoreSHA256=first[-1],verifiedProfiles=1,verifiedGroups=0,emptyDataDirConfirmed=True,browserLaunchRequested=False,nativeNoProcessReadback=True);receipt.end()
        receipt.start('first_orderly_shutdown_and_store_proof');session.close();session=None;verify_store(tmp,source,plan,review,first);receipt.end()
        receipt.start('native_reopen_same_private_config');session=group.Session(app,tmp,env);ui=session.ui;ui.require_text('Fingerprint Chromium '+TAG);wait(lambda:ui.button(PAGES['profiles'][1]),'profile_navigation_missing');ui.require_text(NAME);ui.require_text('未观测到进程');verify_store(tmp,source,plan,review,first);verify_no_browser_process(session,tmp);receipt.end()
        receipt.start('reopened_native_snapshot_and_prior_mapping');receipt.value['chooserSelectionProofs'].append(snapshot_review(ui,snapshot,home_proof,verify_sources,source,plan,receipt));inspect_source(ui,receipt);receipt.step('reopened_prior_mapping');ui.require_status('此前已对该源记录进行映射，未新增环境。');ui.require_text('此前映射的环境仍在活跃列表中。');ui.require_text(first[0]);ui.require_text('#1');verify_store(tmp,source,plan,review,first);verify_no_browser_process(session,tmp);receipt.value['priorMappingNoNewWrite']=True;receipt.end()
        receipt.start('second_orderly_shutdown_and_source_tree_proof');session.close();session=None;final=verify_store(tmp,source,plan,review,first);home_proof.verify();verify_sources();receipt.value['kernelFinalVerify']=prepare_kernel(kernel_fixture,tmp,env,'verify',receipt);receipt.value.update(reopenedStoreSHA256=final[-1],sourceFilesUnchanged=True,ownedBrowserProcessObserved=False,ownedBrowserProcessCount=0);shutil.rmtree(tmp);tmp=None;receipt.end();receipt.passed()
    except Exception as error:
        if session is not None:
            if session.ui is not None and session.proc.poll() is None:
                try:receipt.value['nativeDiagnostic']=session.ui.diagnostics()
                except Exception:receipt.value['nativeDiagnostic']={'observationUnavailable':True}
            session.abort()
        receipt.fail(error);raise SystemExit('Native one-profile acceptance incomplete: '+receipt.value['failurePhase']+' '+receipt.value['failureCode'])


def main():
    p=argparse.ArgumentParser();p.add_argument('app',type=Path);p.add_argument('fixture',type=Path);p.add_argument('cli',type=Path);p.add_argument('kernel_fixture',type=Path);p.add_argument('report_dir',type=Path);args=p.parse_args()
    base=Path(os.environ['RUNNER_TEMP']).resolve(strict=True);root=args.report_dir
    require(root.is_absolute() and root.parent.resolve(strict=True)==base and re.fullmatch(r'native-profile-migration-[0-9]+-[0-9]+',root.name) and not root.exists() and not root.is_symlink(),'private_workspace_required')
    root.mkdir(mode=0o700);commit=os.environ['GITHUB_SHA'];require(re.fullmatch('[0-9a-f]{40}',commit),'unexpected_checkout');run(args,Receipt(root/'report.json',commit))

if __name__=='__main__':main()
