"""Native two-name import/reopen acceptance. Only disposable synthetic data."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import secrets
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time

from policy import (GateError, GROUP_NAMES, IMPORT_TITLE, SNAPSHOT_CONSENT,
                    GROUP_CONSENT, SNAPSHOT_TITLE, STAGE_TITLE, capture_private_home, require,
                    verify_review_manifest)

HERE=Path(__file__).resolve().parent
REPO=HERE.parents[3]
VISUAL=HERE.parent/"native_visual"
sys.path.insert(0,str(VISUAL))
LEGACY_DB="openbrowser-data.db"
SNAPSHOT_FILE="legacy-sqlite-snapshot.sqlite"
STAGE_FILE="legacy-group-metadata-stage-v1.json"
STORE_REL=Path("config/OpenBrowser-Migration-Preview/profiles/preview-profiles-v1.json")
HASH=re.compile(r"[0-9a-f]{64}")
PHASES=("native_prerequisites","synthetic_snapshot_and_stage","initial_empty_preview",
        "native_snapshot_chooser_and_review","native_stage_chooser_and_review",
        "explicit_group_consent_and_readback","actual_group_and_profile_pages",
        "first_orderly_shutdown_and_store_proof","native_reopen_same_private_config",
        "reopened_group_and_profile_pages","second_orderly_shutdown_and_source_proof")
# Any unanticipated exception is reduced to a fixed category. No source paths,
# app stdout, accessibility dump, raw process error or user-inferred details.
CODES={"accessibility_tree_bound","ambiguous_native_control","ambiguous_owned_application",
       "ambiguous_native_chooser","ambiguous_chooser_location","control_not_operable",
       "unexpected_native_action","chooser_owner_unproven","chooser_owner_or_title_missing",
       "unexpected_chooser_title","native_scroll_unavailable","native_control_not_showing",
       "native_control_missing","native_control_changed","native_action_rejected",
       "unexpected_prechecked_consent","checkbox_not_checked","consent_guard_missing",
       "native_marker_missing","native_marker_changed","import_panel_scope_ambiguous",
       "import_panel_scope_unproven","native_success_is_alert","native_success_status_unproven",
       "unsafe_synthetic_destination","chooser_not_active","chooser_location_missing",
       "chooser_focus_changed","chooser_location_rejected","chooser_location_readback_failed",
       "chooser_location_changed_before_accept","chooser_open_not_ready","chooser_open_changed_before_accept","chooser_close_unconfirmed",
       "chooser_file_table_bound","chooser_folder_row_unproven","chooser_folder_row_ambiguous",
       "chooser_selection_readback_failed","chooser_selection_precondition_failed","chooser_folder_row_changed",
       "chooser_selection_rejected","chooser_folder_list_not_proven","chooser_show_location_unavailable","chooser_home_ambiguous",
       "stage_manifest_invalid","native_host_unavailable","unexpected_checkout",
       "untrusted_artifact","private_workspace_required","snapshot_cli_failed",
       "snapshot_receipt_invalid","stage_receipt_invalid","unsafe_fixture_file",
       "fixture_source_changed","unexpected_initial_store","premature_metadata_write",
       "unexpected_imported_store","filesystem_durability_warning","native_shutdown_unconfirmed",
       "private_config_reopened_unproven","native_cleanup_unconfirmed","unexpected_native_error",
       "project_navigation_missing","profile_navigation_missing","initial_project_empty_missing","profile_empty_missing",
       "initial_kernel_marker_missing"}


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def file_bytes(path, max_bytes=16*1024*1024):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,"rb") as stream:
        info=os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid==os.getuid() and
                stat.S_IMODE(info.st_mode)&0o077==0 and info.st_nlink==1 and
                0<info.st_size<=max_bytes,"unsafe_fixture_file")
        raw=stream.read(max_bytes+1)
        after=os.fstat(stream.fileno())
        require(len(raw)==info.st_size and (info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns)==
                (after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns),"fixture_source_changed")
        return raw


def artifact_hash(path):
    require(path.is_file() and not path.is_symlink() and path.resolve()==path,"untrusted_artifact")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream,"sha256").hexdigest()


def file_snapshot(path):
    if not path.exists():
        require(not path.is_symlink(),"unsafe_fixture_file")
        return None
    return sha(file_bytes(path))


def unique_json(raw):
    def pairs(items):
        result={}
        for key,value in items:
            require(key not in result,"stage_manifest_invalid")
            result[key]=value
        return result
    return json.loads(raw,object_pairs_hook=pairs,parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))


def safe_cli(cli,args,env,work):
    result=subprocess.run([str(cli),*args],env=env,cwd=work,check=False,timeout=100,
                          stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    require(result.returncode==0 and 0<len(result.stdout)<=128*1024,"snapshot_cli_failed")
    return unique_json(result.stdout)


def prep_synthetic(cli,tmp,env):
    home=tmp/"home"
    source, snapshot, stage=(home/name for name in ("frozen-source","snapshot","stage"))
    for directory in (source,snapshot,stage):
        directory.mkdir(mode=0o700)
    source_file=source/LEGACY_DB
    fd=os.open(source_file,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
    os.close(fd)
    db=sqlite3.connect(source_file)
    try:
        db.executescript((REPO/"desktop/internal/legacymigration/testdata/current-schema.sql").read_text(encoding="utf8"))
        for index,name in enumerate(GROUP_NAMES):
            legacy=("ga","gb")[index]
            payload={"id":legacy,"name":name}
            if index==0:
                payload["private"]="SYNTHETIC_DO_NOT_IMPORT_GROUP_PAYLOAD"
            db.execute("INSERT INTO groups(id,name,data) VALUES(?,?,?)",
                       (legacy,name,json.dumps(payload,ensure_ascii=False)))
        # A synthetic, valid legacy profile remains only in the source and
        # read-only plan; the native groups-only action must never add it.
        db.execute("INSERT INTO profiles(id,name,group_id,trashed,data) VALUES(?,?,?,?,?)",
                   ("p1","Synthetic profile", "ga",0,
                    json.dumps({"id":"p1","name":"Synthetic profile","groupId":"ga","trashed":False,
                                "engine":"chromium","engineVersion":"158.0.0.1",
                                "private":"SYNTHETIC_DO_NOT_IMPORT_PROFILE_PAYLOAD"})))
        db.commit()
    finally:
        db.close()
    require({p.name for p in source.iterdir()}=={LEGACY_DB},"unsafe_fixture_file")
    origin={source_file:sha(file_bytes(source_file))}
    result=safe_cli(cli,["prepare","--source",str(source),"--destination",str(snapshot),
                         "--confirm-offline-copy"],env,tmp/"work")
    source_sha,plan_sha=result.get("snapshotSha256"),result.get("planSha256")
    require(result.get("readOnlyReviewReady") is True and result.get("durabilityConfirmed") is True and
            result.get("applyAllowed") is False and isinstance(source_sha,str) and HASH.fullmatch(source_sha) and
            isinstance(plan_sha,str) and HASH.fullmatch(plan_sha) and result.get("summary",{}).get("groupCandidates")==2,
            "snapshot_receipt_invalid")
    snapshot_file=snapshot/SNAPSHOT_FILE
    require(sha(file_bytes(snapshot_file))==source_sha,"snapshot_receipt_invalid")
    origin[snapshot_file]=source_sha
    selected=safe_cli(cli,["stage-groups","--snapshot",str(snapshot),"--destination",str(stage),
                           "--expect-sha256",source_sha,"--approved-plan-sha256",plan_sha,
                           "--group-id","ga","--group-id","gb","--confirm-group-metadata-only"],env,tmp/"work")
    r=selected.get("groupStage",{})
    manifest_sha=r.get("manifestSha256")
    require(selected.get("status")=="group_metadata_staged_not_applied" and
            selected.get("durabilityConfirmed") is True and selected.get("applyAllowed") is False and
            r.get("sourceSha256")==source_sha and r.get("approvedPlanSha256")==plan_sha and
            r.get("groupCount")==2 and r.get("alreadyPresent") is False and isinstance(manifest_sha,str) and
            HASH.fullmatch(manifest_sha),"stage_receipt_invalid")
    stage_file=stage/STAGE_FILE
    manifest_raw=file_bytes(stage_file)
    require(sha(manifest_raw)==manifest_sha and len(manifest_raw)==r.get("manifestBytes"),"stage_receipt_invalid")
    origin[stage_file]=manifest_sha
    names=verify_review_manifest(unique_json(manifest_raw),source=source_sha,plan=plan_sha,
                                 expected_groups=dict(zip(("ga","gb"),GROUP_NAMES)))
    return snapshot,stage,origin,names,source_sha,plan_sha,manifest_sha


def read_store(tmp):
    value=unique_json(file_bytes(tmp/STORE_REL))
    require(type(value) is dict and value.get("schema")==2 and
            type(value.get("groups")) is dict and value.get("profiles")=={} and
            value.get("retiredDataDirs")=={},"unexpected_imported_store")
    return value


def verify_store(tmp,names,source,plan,manifest):
    value=read_store(tmp)
    require(value["groups"]=={target:{"id":target,"name":name,"revision":1} for target,name in names.items()},
            "unexpected_imported_store")
    ledger=value.get("groupImports")
    require(type(ledger) is dict and set(ledger)=={manifest},"unexpected_imported_store")
    proof=ledger[manifest]
    require(type(proof) is dict and set(proof)=={"sourceSHA256","planSHA256","groups"} and
            proof["sourceSHA256"]==source and proof["planSHA256"]==plan and
            type(proof["groups"]) is list and len(proof["groups"])==len(names),"unexpected_imported_store")
    actual={row["id"]:row["nameSHA256"] for row in proof["groups"] if type(row) is dict and set(row)=={"id","nameSHA256"}}
    require(actual=={key:sha(name.encode("utf8")) for key,name in names.items()},"unexpected_imported_store")
    return sha(file_bytes(tmp/STORE_REL))


def env_for(tmp):
    from capture import child_env
    full=child_env(tmp)
    # Never pass auth, development/inspector settings, runner credentials,
    # arbitrary proxy config or user paths to the disposable app.
    allowed={"PATH","HOME","USERPROFILE","TMP","TEMP","TMPDIR","APPDATA","LOCALAPPDATA",
             "XDG_CONFIG_HOME","XDG_DATA_HOME","XDG_CACHE_HOME","XDG_STATE_HOME","XAUTHORITY",
             "DISPLAY","DBUS_SESSION_BUS_ADDRESS","GDK_BACKEND","GDK_SCALE","GDK_DPI_SCALE",
             "NO_AT_BRIDGE","GTK_A11Y","LIBGL_ALWAYS_SOFTWARE"}
    env={key:value for key,value in full.items() if key in allowed}
    runtime=tmp/"xdg-runtime";runtime.mkdir(mode=0o700)
    env.update(XDG_RUNTIME_DIR=str(runtime),LANG="C.UTF-8",LC_ALL="C.UTF-8",
               GIO_USE_VFS="local")
    return env


class Receipt:
    def __init__(self,path,commit):
        self.path=path;self.index=0;self.started=None;self.phase_name=None
        self.value={"schema":"ob-native-group-migration-v1","commit":commit,
                    "status":"incomplete","phases":[],
                    "scope":"real production Wails/GTK chooser and accessible controls; synthetic SQLite and private preview configuration only",
                    "limits":["Two synthetic group names, one Ubuntu Linux x64 runtime, zh-CN light theme.",
                              "No original user data, full legacy migration, credentials, browser launch, other OS or power-loss claims.",
                              "Private X11/DBus/HOME; no external navigation. Network namespace not asserted."]}
        self.write()
    def write(self):
        from capture import write_report
        write_report(self.path,self.value)
    def start(self,name):
        require(self.index<len(PHASES) and PHASES[self.index]==name,"unexpected_native_error")
        self.phase_name=name;self.started=time.monotonic();self.value["currentPhase"]=name;self.write()
    def step(self,name):
        # Fixed reviewable substep names disambiguate an incomplete native
        # phase without leaking arbitrary accessibility data or paths.
        require(re.fullmatch("[a-z_]{1,60}",name),"unexpected_native_error")
        self.value["currentStep"]=name;self.write()
    def end(self):
        self.value.pop("currentStep",None)
        self.value["phases"].append({"name":self.phase_name,"passed":True,
                                    "durationMs":int((time.monotonic()-self.started)*1000)})
        self.index+=1;self.phase_name=None;self.value.pop("currentPhase",None);self.write()
    def fail(self,error):
        code=str(error) if isinstance(error,GateError) and str(error) in CODES else "unexpected_native_error"
        if self.phase_name:
            self.value["phases"].append({"name":self.phase_name,"passed":False,
                                        "durationMs":int((time.monotonic()-self.started)*1000)})
        self.value.pop("currentPhase",None);self.value["failurePhase"]=self.phase_name or "startup_or_cleanup"
        if "currentStep" in self.value:self.value["failureStep"]=self.value.pop("currentStep")
        self.value["failureCode"]=code;self.write()
    def passed(self):
        require(self.index==len(PHASES),"unexpected_native_error")
        self.value["status"]="succeeded";self.write()


class Session:
    def __init__(self,app,tmp,env):
        from native_ui import MigrationNative
        from capture import fit
        self.proc=subprocess.Popen([str(app)],cwd=tmp/"work",env=env,start_new_session=True,
                                   stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        self.ui=None
        try:
            self.ui=MigrationNative(self.proc)
            fit(self.ui,(1448,960))
        except Exception:
            self.abort()
            raise
    def group_gone(self):
        # Signal 0 only; never kill other processes by wildcard or process name.
        try: os.killpg(self.proc.pid,0)
        except ProcessLookupError:return True
        return False
    def close(self):
        from native_ui import wait
        require(self.proc.poll() is None and self.ui is not None,"native_shutdown_unconfirmed")
        self.ui.close()
        require(self.proc.wait(timeout=25)==0,"native_shutdown_unconfirmed")
        wait(self.group_gone,"native_cleanup_unconfirmed",12)
    def abort(self):
        if self.proc.poll() is None:
            try:
                if self.ui is not None:self.ui.close()
                self.proc.wait(timeout=8)
            except Exception:
                if self.proc.poll() is None:self.proc.kill();self.proc.wait(timeout=10)


def pages(ui,empty,receipt):
    from native_ui import wait
    from evidence import PAGES
    # Exactly the navigation and visible markers already verified by the
    # successful native visual workflow on both Ubuntu themes.
    receipt.step("project_navigation")
    wait(lambda:ui.button(PAGES["groups"][1]),"project_navigation_missing")
    receipt.step("project_rows")
    if empty:
        wait(lambda:ui.marker(PAGES["groups"][2]),"initial_project_empty_missing")
    else:
        for name in GROUP_NAMES:ui.require_text(name)
    receipt.step("profile_navigation")
    wait(lambda:ui.button(PAGES["profiles"][1]),"profile_navigation_missing")
    receipt.step("profile_empty_marker")
    wait(lambda:ui.marker(PAGES["profiles"][2]),"profile_empty_missing")


def run(args,receipt):
    session=None
    tmp=None
    app,fixture,cli=(p.resolve(strict=True) for p in (args.app,args.fixture,args.cli))
    try:
        receipt.start("native_prerequisites")
        require(sys.platform=="linux" and os.getuid()!=0 and os.uname().machine=="x86_64" and
                os.environ.get("RUNNER_ENVIRONMENT")=="github-hosted" and
                os.environ.get("GITHUB_ACTIONS")=="true" and bool(os.environ.get("DISPLAY")) and
                bool(os.environ.get("DBUS_SESSION_BUS_ADDRESS")),"native_host_unavailable")
        for cmd in ("xdotool","xprop","wmctrl"):require(shutil.which(cmd),"native_host_unavailable")
        from native_ui import wait
        from capture import git
        require(git("rev-parse","HEAD")==receipt.value["commit"] and not git("status","--porcelain"),"unexpected_checkout")
        receipt.value["appSha256"]=artifact_hash(app);receipt.value["fixtureSha256"]=artifact_hash(fixture)
        receipt.value["cliSha256"]=artifact_hash(cli)
        base=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
        tmp=Path(tempfile.mkdtemp(prefix="ob-group-migration-",dir=base)).resolve(strict=True)
        require(tmp.parent==base and stat.S_IMODE(tmp.stat().st_mode)==0o700,"private_workspace_required")
        env=env_for(tmp)
        receipt.end()
        receipt.start("synthetic_snapshot_and_stage")
        snapshot,stage,origin,names,source,plan,manifest=prep_synthetic(cli,tmp,env)
        home=tmp/"home"
        require(env.get("HOME")==str(home),"private_workspace_required")
        marker=home/("ob-home-proof-"+secrets.token_hex(16))
        marker.mkdir(mode=0o700)
        home_proof=capture_private_home(home,marker)
        def verify_sources():
            for p,before in origin.items():
                require(sha(file_bytes(p))==before,"fixture_source_changed")
            require({p.name for p in snapshot.iterdir()}=={SNAPSHOT_FILE} and
                    {p.name for p in stage.iterdir()}=={STAGE_FILE} and
                    {p.name for p in (home/"frozen-source").iterdir()}=={LEGACY_DB},
                    "fixture_source_changed")
        receipt.value.update(sourceSHA256=source,planSHA256=plan,manifestSHA256=manifest,
                             reviewedGroupCount=len(names),syntheticSourceFileCount=len(origin))
        subprocess.run([str(fixture),str(tmp/"config"),"light"],env=env,cwd=tmp/"work",
                       check=True,timeout=30,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        receipt.end()
        receipt.start("initial_empty_preview")
        session=Session(app,tmp,env);ui=session.ui
        from evidence import PAGES
        receipt.step("initial_kernel_marker")
        wait(lambda:ui.marker(PAGES["kernels"][2]),"initial_kernel_marker_missing")
        pages(ui,True,receipt)
        initial=file_snapshot(tmp/STORE_REL)
        if initial is not None:
            v=read_store(tmp)
            require(v["groups"]=={} and "groupImports" not in v,"unexpected_initial_store")
        receipt.end()
        receipt.start("native_snapshot_chooser_and_review")
        receipt.step("migration_navigation")
        ui.open_workspace_entry(wait,"旧版数据迁移预检","迁移预演")
        receipt.step("snapshot_consent")
        ui.require_disabled("选择快照并预检")
        ui.check_product(SNAPSHOT_CONSENT)
        ui.click_product("选择快照并预检")
        receipt.step("owned_snapshot_chooser")
        receipt.value["chooserSelectionProofs"]=[ui.choose_directory(SNAPSHOT_TITLE,snapshot,home_proof,verify_sources)]
        receipt.step("snapshot_review_markers")
        ui.require_text("已生成只读审核计划")
        ui.require_text(source)
        ui.require_text(plan)
        ui.require_text("分组记录 (2)")
        require(file_snapshot(tmp/STORE_REL)==initial,"premature_metadata_write")
        receipt.end()
        receipt.start("native_stage_chooser_and_review")
        receipt.step("stage_selection_control")
        ui.require_text(IMPORT_TITLE)
        ui.click_product("选择分组暂存清单")
        receipt.step("owned_stage_chooser")
        receipt.value["chooserSelectionProofs"].append(ui.choose_directory(STAGE_TITLE,stage,home_proof,verify_sources))
        receipt.step("stage_review_markers")
        section=ui.import_scope("添加已审核的分组")
        ui.require_text("待审核分组 (2)",section)
        ui.require_text(manifest,section)
        for name in GROUP_NAMES:ui.require_text(name,section)
        ui.require_disabled("添加已审核的分组",section)
        require(file_snapshot(tmp/STORE_REL)==initial,"premature_metadata_write")
        receipt.end()
        receipt.start("explicit_group_consent_and_readback")
        receipt.step("group_consent")
        ui.check_product(GROUP_CONSENT,section)
        ui.click_product("添加已审核的分组",section)
        receipt.step("stored_group_result")
        ui.require_status("已核实新增分组: 2")
        require(ui.find_text("已能读到分组状态，但无法确认写入持久性。请先检查分组，再进行其他操作。") is None,
                "filesystem_durability_warning")
        receipt.value["nativeReadbackConfirmed"]=True
        receipt.end()
        receipt.start("actual_group_and_profile_pages")
        pages(ui,False,receipt)
        receipt.end()
        receipt.start("first_orderly_shutdown_and_store_proof")
        session.close();session=None
        store1=verify_store(tmp,names,source,plan,manifest)
        receipt.value["firstStoreSHA256"]=store1
        receipt.end()
        receipt.start("native_reopen_same_private_config")
        # Reuse precisely the same environment/config; do not re-seed or
        # regenerate anything on reopen.
        require(file_snapshot(tmp/STORE_REL)==store1,"private_config_reopened_unproven")
        session=Session(app,tmp,env)
        receipt.end()
        receipt.start("reopened_group_and_profile_pages")
        receipt.step("reopened_kernel_marker")
        wait(lambda:session.ui.marker(PAGES["kernels"][2]),"initial_kernel_marker_missing")
        pages(session.ui,False,receipt)
        receipt.end()
        receipt.start("second_orderly_shutdown_and_source_proof")
        session.close();session=None
        store2=verify_store(tmp,names,source,plan,manifest)
        require(store1==store2,"private_config_reopened_unproven")
        home_proof.verify()
        verify_sources()
        receipt.value.update(reopenedStoreSHA256=store2,sourceFilesUnchanged=True,
                             verifiedGroups=2,verifiedProfiles=0)
        # Only the freshly created, owned runner root is removed after BOTH
        # orderly exits. Any failure leaves it to disposable runner teardown.
        shutil.rmtree(tmp);tmp=None
        receipt.end()
        receipt.passed()
    except Exception as error:
        if session is not None:
            if session.ui is not None and session.proc.poll() is None:
                try:receipt.value["nativeDiagnostic"]=session.ui.diagnostics()
                except Exception:receipt.value["nativeDiagnostic"]={"observationUnavailable":True}
            try:session.abort()
            except Exception:pass
        receipt.fail(error)
        print("Native group import acceptance incomplete:",receipt.value["failurePhase"],receipt.value["failureCode"])
        return 1
    print("Native group import/reopen acceptance passed: 2 exact synthetic groups; no profiles imported.")
    return 0


def main():
    p=argparse.ArgumentParser(description=__doc__)
    for name in ("app","fixture","cli","out"):p.add_argument(name,type=Path)
    args=p.parse_args()
    commit=os.environ.get("GITHUB_SHA","")
    require(re.fullmatch("[a-f0-9]{40}",commit),"unexpected_checkout")
    require(args.out.is_absolute() and args.out.parent.resolve()==Path(os.environ["RUNNER_TEMP"]).resolve() and
            args.out.name.startswith("native-group-migration-"),"private_workspace_required")
    args.out.mkdir(mode=0o700)
    receipt=Receipt(args.out/"report.json",commit)
    return run(args,receipt)


if __name__=="__main__":
    raise SystemExit(main())
