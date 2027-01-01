#!/usr/bin/env python3
"""Native idle-workbench benchmark; requires a disposable egress-isolated runner."""
import argparse
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time

from metrics import sample_window, summarize
from ownership import Observer
from offline import guard as guard_offline
from diagnostics import safe_exception

# Reuse genuine owned-window/accessibility and native pixel geometry checks.
VISUAL = Path(__file__).resolve().parents[1] / "native_visual"
sys.path.insert(0,str(VISUAL))
from evidence import BASE_COMMIT, SIZE, digest, parse_viewport, write_report

PAGES=("profiles","kernels")
MARKERS={
    "legacy":{"profiles":"暂无窗口","kernels":"尚无可用内核。请下载内核，或选择本地可执行文件。"},
    "wails":{"profiles":"暂无窗口","kernels":"尚无已安装内核。"},
}
NAV={"profiles":("窗口管理","环境管理"),"kernels":("内核管理",)}
INITIAL={"legacy":"profiles","wails":"kernels"}
SCHEMA="ob-native-perf-v1"
# Pinned Browserapp/frontend/workbench/index.html is copied to roxy-ui.
# Electron BrowserWindow's constructor title is only the initial title; the
# loaded document title is the ordinary native window's title.
LEGACY_DOCUMENT_TITLE="OpenBrowser 工作台"
LEGACY_TITLE_MAX_BYTES=1<<20
LEGACY_TITLE_ERROR="legacy Workbench native document title provenance mismatch"
BROWSER_FLAGS=("--force-device-scale-factor=1","--force-color-profile=srgb",
               "--force-renderer-accessibility","--disable-background-networking",
               "--disable-component-update","--lang=zh-CN")


def checked_output(cmd, timeout=20):
    return subprocess.check_output(cmd,text=True,timeout=timeout).strip()


def inspect_preview_artifacts(args):
    """Verify only the clean native preview and fixture, without a legacy checkout."""
    goos="windows" if sys.platform=="win32" else "linux"
    repo=Path(__file__).resolve().parents[4]
    preview_rev=checked_output(["git","-C",str(repo),"rev-parse","HEAD"])
    if checked_output(["git","-C",str(repo),"status","--porcelain","--untracked-files=no"]):
        raise RuntimeError("preview checkout has tracked modifications (build a pinned commit)")
    preview=args.preview.resolve()
    fixture=args.fixture.resolve()
    info=checked_output(["go","version","-m",str(preview)])
    revision=re.search(r"(?m)^\s*build\s+vcs\.revision=(\w+)",info)
    modified=re.search(r"(?m)^\s*build\s+vcs\.modified=(\w+)",info)
    if not revision or revision[1]!=preview_rev or not modified or modified[1]!="false":
        raise RuntimeError("preview executable does not prove it was built from the clean checked-out commit")
    if not re.search(r"(?m)^\s*build\s+GOOS="+goos+r"$",info) or not re.search(r"(?m)^\s*build\s+GOARCH=amd64$",info):
        raise RuntimeError("expected native x64 preview executable")
    if not re.search(r"(?m)^\s*path\s+github\.com/zhu748/OpenBrowser/desktop$",info):
        raise RuntimeError("unexpected preview executable build path")
    if not re.search(r"(?m)^\s*build\s+-tags=[^\n]*(?:desktop)[^\n]*(?:production)",info):
        raise RuntimeError("expected desktop,production Wails build tags")
    fi=checked_output(["go","version","-m",str(fixture)])
    if not re.search(r"(?m)^\s*path\s+github\.com/zhu748/OpenBrowser/desktop/frontend/scripts/native_visual/fixture$",fi) or not re.search(
        r"(?m)^\s*build\s+vcs\.revision="+re.escape(preview_rev)+r"$",fi) or not re.search(r"(?m)^\s*build\s+vcs\.modified=false$",fi) or not re.search(
        r"(?m)^\s*build\s+GOOS="+goos+r"$",fi) or not re.search(r"(?m)^\s*build\s+GOARCH=amd64$",fi):
        raise RuntimeError("fixture executable is not the same clean tagged source checkout/architecture")
    if goos=="linux" and "webkit2_41" not in info:
        raise RuntimeError("Linux Wails preview must use WebKitGTK 4.1")
    if platform.machine().lower() not in ("amd64","x86_64"):
        raise RuntimeError("benchmark currently requires a native x64 runner")
    return preview, fixture, {
        "commit":preview_rev,"executableSha256":digest(preview),
        "fixtureSha256":digest(fixture),"build":"desktop,production",
    }


class _DocumentTitle(HTMLParser):
    """Require one explicit title in the head; no fallback/ambiguous title."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.in_head=False
        self.in_title=False
        self.titles=[]
        self.parts=[]
        self.invalid=False

    def handle_starttag(self,tag,attrs):
        if self.in_title:
            self.invalid=True
        if tag=="head":
            if self.in_head:
                self.invalid=True
            self.in_head=True
        elif tag=="title":
            if not self.in_head or self.in_title or attrs:
                self.invalid=True
            self.in_title=True
            self.parts=[]

    def handle_endtag(self,tag):
        if tag=="title":
            if not self.in_title:
                self.invalid=True
            else:
                self.titles.append("".join(self.parts))
            self.in_title=False
        elif tag=="head":
            if self.in_title or not self.in_head:
                self.invalid=True
            self.in_head=False
        elif self.in_title:
            self.invalid=True

    def handle_data(self,data):
        if self.in_title:
            self.parts.append(data)


def legacy_document_title(app):
    """Check both pinned source and generated Workbench index immediately.

    This validates static provenance, not an observed native window. An
    unknown title, missing file, unconfined path or ambiguous HTML fails
    before launch rather than broadening the X11/UIA ownership selector.
    """
    root=app.resolve(strict=True)
    for relative in ("frontend/workbench/index.html","roxy-ui/index.html"):
        path=root/relative
        try:
            if path.resolve(strict=True)!=path or not path.is_file():
                raise ValueError("not an exact ordinary Workbench index")
            with path.open("rb") as file:
                body=file.read(LEGACY_TITLE_MAX_BYTES+1)
            if not body or len(body)>LEGACY_TITLE_MAX_BYTES:
                raise ValueError("invalid bounded Workbench index")
            html=body.decode("utf-8",errors="strict")
            # Also require the exact literal from the pinned source. This
            # avoids accepting comments/entities that an HTMLParser could
            # tokenize differently from an actual RCDATA title.
            if html.count("<title>"+LEGACY_DOCUMENT_TITLE+"</title>")!=1:
                raise ValueError("title literal changed")
            parser=_DocumentTitle()
            parser.feed(html)
            parser.close()
            if (parser.invalid or parser.in_title or parser.in_head
                    or parser.titles!=[LEGACY_DOCUMENT_TITLE]):
                raise ValueError("unexpected or ambiguous document title")
        except (OSError,UnicodeError,ValueError):
            raise RuntimeError(LEGACY_TITLE_ERROR) from None
    return LEGACY_DOCUMENT_TITLE


def inspect_artifacts(args):
    app=args.legacy_app.resolve()
    legacy_rev=checked_output(["git","-C",str(app),"rev-parse","HEAD"])
    if legacy_rev!=BASE_COMMIT:
        raise RuntimeError("legacy checkout is not the pinned baseline")
    if checked_output(["git","-C",str(app),"status","--porcelain","--untracked-files=no"]):
        raise RuntimeError("legacy tracked sources modified")
    goos="windows" if sys.platform=="win32" else "linux"
    electron=app/"node_modules"/"electron"/"dist"/("electron.exe" if goos=="windows" else "electron")
    if not (app/"roxy-ui"/"index.html").is_file() or not electron.is_file():
        raise RuntimeError("pre-build the pinned default legacy Workbench and Electron dependencies")
    if not electron.resolve().is_relative_to(app):
        raise RuntimeError("legacy Electron path escapes isolated checkout")
    legacy_title=legacy_document_title(app)
    legacy_version=json.loads((app/"package.json").read_text(encoding="utf-8"))["version"]
    electron_version=json.loads((app/"node_modules"/"electron"/"package.json").read_text(encoding="utf-8"))["version"]
    preview,fixture,preview_meta=inspect_preview_artifacts(args)
    # Do not compare a mismatched binary architecture.
    with electron.open("rb") as f:
        if goos=="windows":
            if f.read(2)!=b"MZ":
                raise RuntimeError("legacy executable is not a PE")
            f.seek(0x3c); offset=int.from_bytes(f.read(4),"little")
            if offset<64 or offset>1<<20:
                raise RuntimeError("legacy PE header bounds invalid")
            f.seek(offset)
            if f.read(6)!=b"PE\0\0\x64\x86":
                raise RuntimeError("legacy Electron executable is not x64")
        else:
            header=f.read(20)
            if len(header)!=20 or header[:6]!=b"\x7fELF\x02\x01" or header[18:20]!=b"\x3e\x00":
                raise RuntimeError("legacy Electron executable is not native x64 ELF")
    return app, electron, preview, fixture, {
        "legacy":{"commit":legacy_rev,"appVersion":legacy_version,"electronVersion":electron_version,
                   "executableSha256":digest(electron),"build":"pinned default Workbench",
                   "nativeDocumentTitle":legacy_title},
        "wails":preview_meta,
    }


def private_environment(tmp, wails_only=False):
    from capture import child_env
    env=child_env(tmp)
    # No ambient app tokens, automation options, debug endpoints or external
    # proxy credentials; external egress denial remains an operator prerequisite.
    for k in tuple(env):
        upper=k.upper()
        if upper.startswith(("OPENBROWSER_","ELECTRON_","WEBVIEW2_","WEBKIT_","CHROME_","CHROMIUM_")) or upper in (
            "NODE_OPTIONS","NODE_PATH","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","NO_PROXY"):
            env.pop(k,None)
    if not wails_only or sys.platform=="win32":
        env["WEBVIEW2_USER_DATA_FOLDER"]=str(tmp/"webview2")
        env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"]=" ".join(BROWSER_FLAGS)
    env["LANG"]="zh_CN.UTF-8"
    env["LC_ALL"]="zh_CN.UTF-8"
    return env


def launch_spec(args, artifacts, variant, tmp):
    app,electron,preview,fixture,meta=artifacts
    wails_only=getattr(args,"wails_only",False)
    if wails_only and variant!="wails":
        raise RuntimeError("preview-only native run refuses a legacy launch")
    env=private_environment(tmp,wails_only)
    if variant=="wails":
        subprocess.run([str(fixture),str(tmp/"config"),"light"],env=env,cwd=tmp/"work",
                       check=True,timeout=25,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        return [str(preview)],env,"OpenBrowser (migration preview)"
    # Check the exact same known rendered title again before every legacy
    # launch. NativeLinux and the Windows HWND adapter both retain their
    # strict PID / unique visible window / exact title checks.
    title=legacy_document_title(app)
    if meta["legacy"].get("nativeDocumentTitle")!=title:
        raise RuntimeError(LEGACY_TITLE_ERROR)
    root=tmp/"legacy-data"
    env.update(OPENBROWSER_USER_DATA=str(root),OPENBROWSER_MASTER_KEY=secrets.token_hex(32),
               OPENBROWSER_API_PORT="0",OPENBROWSER_RENDERER="workbench",OPENBROWSER_ROXY_UI="1")
    subprocess.run(["node",str(Path(__file__).with_name("seed_legacy.cjs")),str(app),str(root)],
                   env=env,cwd=tmp/"work",check=True,timeout=25,
                   stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    # Both hosts start the normal native desktop, not DevTools/headless mode.
    flags=list(BROWSER_FLAGS)
    if sys.platform=="linux":
        flags.append("--ozone-platform=x11")
    # No --no-sandbox, --disable-setuid-sandbox, or equivalent.
    return [str(electron),*flags,str(app)],env,title


def open_native(proc,title):
    if sys.platform=="linux":
        from linux_adapter import NativeLinux
        return NativeLinux(proc,title)
    import win_native
    # Sequential runs, no global input. The existing driver checks both
    # exact Popen PID and title and observes the owned HWND only.
    before=win_native.TITLE
    try:
        win_native.TITLE=title
        result=win_native.Native(proc)
        result.perf_process=proc
        return result
    finally:
        win_native.TITLE=before


def invoke_local_route(ui,names):
    """Invoke exactly one named native nav control, no coordinate or key fallback."""
    if sys.platform=="linux":
        return ui.invoke_route(names)
    from pywinauto.uia_defines import NoPatternInterfaceError
    from win_native import win32gui,win32process
    proc=ui.perf_process
    if proc.poll() is not None or not win32gui.IsWindow(ui.hwnd) or win32process.GetWindowThreadProcessId(ui.hwnd)[1]!=proc.pid:
        raise RuntimeError("owned window identity lost")
    owner=proc.pid
    hit={}
    for node in ui._nodes():
        if node.element_info.name not in names or not node.is_visible() or not node.is_enabled():
            continue
        for _ in range(3):
            if not node or node.element_info.control_type in ("Window","Document"):
                break
            # Only the named node or its immediate labelled action container.
            if node.element_info.name in names:
                try:
                    action=node.iface_invoke
                except NoPatternInterfaceError:
                    action=None
                if action is not None:
                    ident=tuple(node.element_info.element.GetRuntimeId())
                    hit[ident]=action
                    break
            node=node.parent()
    if len(hit)>1:
        raise RuntimeError("ambiguous named local route")
    if not hit:
        return False
    if proc.poll() is not None or not win32gui.IsWindow(ui.hwnd) or win32process.GetWindowThreadProcessId(ui.hwnd)[1]!=owner:
        raise RuntimeError("window identity changed")
    next(iter(hit.values())).Invoke()
    return True


def observe_ready(ui,variant,page,start,args,observer):
    from capture import expect,fit,snap
    from PIL import ImageChops
    import psutil
    guard_offline(psutil)
    marker=MARKERS[variant][page]
    transition_start=time.monotonic()
    if not ui.marker(marker):
        expect(lambda:invoke_local_route(ui,NAV[page]),"named native navigation unavailable",seconds=20)
    expect(lambda:ui.marker(marker),"matching page-ready marker absent",seconds=35)
    geometry=fit(ui,args.viewport)
    # A page is ready only with correct physical viewport + visible marker.
    if not ui.marker(marker):
        raise RuntimeError("marker disappeared after fitting document")
    previous=snap(ui,geometry,"light",args.viewport)
    ready_at=time.monotonic()
    row={"ready":True,"marker":marker,"geometry":geometry,
         "readyMsSinceLaunch":(ready_at-start)*1000,
         "routeActionToReadyMs":(ready_at-transition_start)*1000,
         "stableSurface":False,"markerRetained":False}
    for _ in range(12):
        time.sleep(.35)
        guard_offline(psutil)
        observer.discover()
        if ui.geometry()!=geometry:
            raise RuntimeError("viewport changed during ready observation")
        frame=snap(ui,geometry,"light",args.viewport)
        if ImageChops.difference(previous,frame).getbbox() is None and ui.marker(marker):
            row["stableSurface"]=True
            row["settledSurfaceMsSinceLaunch"]=(time.monotonic()-start)*1000
            break
        previous=frame
    if not row["stableSurface"]:
        raise RuntimeError("visible native page did not stabilize")
    # Fixed idle settling interval; no UI calls or work while sampling, apart
    # from process observation. Discovery retains previously proved children.
    deadline=time.monotonic()+args.settle_seconds
    while time.monotonic()<deadline:
        guard_offline(psutil)
        observer.discover()
        time.sleep(max(0,min(.5,deadline-time.monotonic())))
    samples=[]
    measurement_start=time.monotonic()
    ticks=int(args.sample_seconds/args.interval)
    for tick in range(ticks+1):
        due=measurement_start+tick*(args.sample_seconds/ticks)
        time.sleep(max(0,due-time.monotonic()))
        guard_offline(psutil)
        samples.append(observer.sample())
    elapsed=samples[-1].timestamp-samples[0].timestamp
    if elapsed>args.sample_seconds+max(.5,args.sample_seconds*.1):
        from metrics import Sample
        last=samples[-1]
        samples[-1]=Sample(last.timestamp,last.rows,(*last.issues,"sampling duration exceeded tolerance"))
    row["window"]=sample_window(samples)
    row["markerRetained"]=ui.marker(marker) and ui.geometry()==geometry
    if not row["markerRetained"]:
        raise RuntimeError("page or viewport changed during idle measurement")
    # Verify correct theme again after the counters; do not capture screenshots
    # while the sampling timer runs (PrintWindow can consume CPU).
    snap(ui,geometry,"light",args.viewport)
    return row


def cleanup(tmp,proc,ui,observer,row):
    errors=row["cleanupErrors"]
    safe=proc is None
    if proc is not None:
        if observer is not None and proc.poll() is None:
            try:
                if observer.discover():
                    errors.append("owned child discovery incomplete before shutdown")
            except Exception as e:
                errors.append("cannot verify child set before shutdown: "+type(e).__name__)
        try:
            if proc.poll() is None and ui is not None:
                if sys.platform=="linux":
                    ui.verify_owner()
                else:
                    from win_native import win32gui,win32process
                    if not win32gui.IsWindow(ui.hwnd) or win32process.GetWindowThreadProcessId(ui.hwnd)[1]!=proc.pid:
                        raise RuntimeError("owned HWND unavailable for close")
                t=time.monotonic()
                ui.close()
                proc.wait(timeout=20)
                row["gracefulCloseMs"]=(time.monotonic()-t)*1000
            elif proc.poll() is None:
                raise RuntimeError("no owned HWND to close gracefully")
            else:
                raise RuntimeError("host exited before requested close")
            if proc.returncode!=0:
                errors.append("host returned nonzero close status")
        except Exception as e:
            errors.append("graceful host close unconfirmed: "+type(e).__name__)
        finally:
            if proc.poll() is None:
                try:
                    # Popen's exact created process handle, never kill by name,
                    # PID scan or an unowned child.
                    proc.kill()
                    proc.wait(timeout=10)
                except Exception as e:
                    errors.append("direct launched host still unconfirmed: "+type(e).__name__)
            row["returncode"]=proc.poll()
        if observer is None:
            errors.append("owned child observation unavailable; private workspace retained")
        else:
            deadline=time.monotonic()+25
            remaining=observer.remaining()
            while remaining and time.monotonic()<deadline:
                time.sleep(.3)
                remaining=observer.remaining()
            row["remainingObservedChildren"]=len(remaining)
            if remaining:
                errors.append("proved descendants still alive after bounded wait; workspace retained")
            else:
                safe=proc.poll() is not None and not errors
    if not safe:
        row["workspaceRetained"]=True
        return False
    deadline=time.monotonic()+25
    while True:
        try:
            shutil.rmtree(tmp)
            row["workspaceRetained"]=False
            return True
        except OSError:
            if time.monotonic()>=deadline:
                errors.append("private workspace release unconfirmed")
                row["workspaceRetained"]=True
                return False
            time.sleep(.5)


def startup_diagnostics(path):
    """Read bounded synthetic stderr privately; report only known error classes."""
    try:
        with path.open("rb") as f:
            first=f.read(32768)
            f.seek(max(0,path.stat().st_size-32768))
            last=f.read(32768)
    except OSError:
        return []
    text=(first+last).decode("utf-8","replace").lower()
    patterns={
        "no usable sandbox":"Electron reported no usable native sandbox",
        "suid sandbox helper binary":"Electron reported SUID sandbox helper misconfiguration",
        "failed to move to new namespace":"desktop subprocess namespace startup was refused",
        "failed to create new network namespace":"desktop subprocess network namespace creation was refused",
        "operation not permitted":"native subprocess reported operation not permitted",
        "cannot open display":"native GTK/X11 display unavailable",
        "missing x server or $display":"native Chromium X11 display unavailable",
        "bwrap:":"WebKit/bubblewrap reported a startup isolation error",
        "failed to launch webkit":"WebKit subprocess launch failed",
        "failed to connect to the bus":"native desktop reported D-Bus connection failure",
    }
    return [description for signature,description in patterns.items() if signature in text]


def run_one(args,artifacts,variant,pair, pages=PAGES):
    import psutil
    from capture import expect
    tmp=Path(tempfile.mkdtemp(prefix="ob-native-perf-")).resolve()
    row={"pair":pair,"platform":sys.platform,"variant":variant,"initialPage":INITIAL[variant],"pages":{},
         "cleanupErrors":[],"workspaceRetained":False}
    proc=ui=observer=None
    stderr_path=tmp/"native-stderr.log"
    stderr_file=None
    try:
        guard_offline(psutil)
        row["lastStage"]="seed"
        argv,env,title=launch_spec(args,artifacts,variant,tmp)
        guard_offline(psutil)
        row["lastStage"]="launch"
        started=time.monotonic()
        stderr_file=stderr_path.open("xb")
        proc=subprocess.Popen(argv,env=env,cwd=tmp/"work",stdout=subprocess.DEVNULL,stderr=stderr_file)
        stderr_file.close();stderr_file=None
        observer=Observer(psutil,proc,variant)
        observer.discover()
        ui=open_native(proc,title)
        marker=MARKERS[variant][INITIAL[variant]]
        expect(lambda:ui.marker(marker),"native initial page not visibly ready",seconds=35)
        row["initialReadyMs"]=(time.monotonic()-started)*1000
        guard_offline(psutil)
        for page in pages:
            row["lastStage"]=page
            row["pages"][page]=observe_ready(ui,variant,page,started,args,observer)
        guard_offline(psutil)
        row["lastStage"]="measurement complete"
    except Exception as e:
        row["error"]=safe_exception(e)
        found=startup_diagnostics(stderr_path)
        if found:row["nativeDiagnosticClasses"]=found
    finally:
        if stderr_file is not None:
            stderr_file.close()
        try:
            cleaned=cleanup(tmp,proc,ui,observer,row)
        except Exception as e:
            row["cleanupErrors"].append("cleanup exception: "+type(e).__name__)
            row["workspaceRetained"]=True
            cleaned=False
    return row,cleaned


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("legacy_app",type=Path,help="Pinned separate legacy Browserapp checkout")
    parser.add_argument("preview",type=Path,help="Current clean production Go/Wails executable")
    parser.add_argument("fixture",type=Path,help="Built native_visual settings fixture executable")
    parser.add_argument("out",type=Path,help="New result directory")
    parser.add_argument("--pairs",type=int,default=3)
    parser.add_argument("--viewport",type=parse_viewport,default=SIZE)
    parser.add_argument("--settle-seconds",type=float,default=5)
    parser.add_argument("--sample-seconds",type=float,default=6)
    parser.add_argument("--interval",type=float,default=.5)
    parser.add_argument("--isolated-egress-blocked",action="store_true",
                        help="Attest prior external egress isolation on a disposable native runner")
    parser.add_argument("--allow-temporary-display-change",action="store_true",
                        help="Reuse hosted-runner-only reversible display mode helper")
    args=parser.parse_args(argv)
    if not (3<=args.pairs<=10 and 3<=args.settle_seconds<=60 and
            4<=args.sample_seconds<=120 and .25<=args.interval<=2 and args.sample_seconds/args.interval>=3):
        parser.error("at least three pairs and bounded settle/sample intervals required")
    if sys.platform not in ("win32","linux") or not args.isolated_egress_blocked:
        parser.error("requires native Windows/Linux x64 disposable runner, isolated outbound egress and explicit attestation")
    import psutil,PIL
    if sys.platform=="win32":
        from win_native import disposable_display
        import pywinauto
        display=disposable_display
        ui_tools={"pywinauto":pywinauto.__version__}
    else:
        from contextlib import nullcontext
        if args.allow_temporary_display_change:
            parser.error("Linux requires the wrapper's private Xvfb display, not display mode changes")
        if not os.environ.get("DISPLAY") or not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
            parser.error("Linux requires private Xvfb + DBus session")
        display=lambda *unused:nullcontext()
        ui_tools={"AT-SPI":"native distro GI"}
    args.out=args.out.resolve()
    args.out.mkdir(mode=0o700)
    manifest=args.out/"performance.json"
    report={"schema":SCHEMA,"status":"incomplete","platform":sys.platform,"os":platform.platform(),
            "arch":platform.machine(),"logicalCpuCount":psutil.cpu_count(),
            "physicalMemoryBytes":psutil.virtual_memory().total,
            "toolVersions":{"python":platform.python_version(),"psutil":psutil.__version__,"pillow":PIL.__version__,**ui_tools},
            "locale":"zh-CN","theme":"light","viewport":list(args.viewport),"scale":1,
            "offline":("verified disposable Linux net/PID/mount namespaces and loopback-only checks" if sys.platform=="linux" else "externally disconnected guest network required; repeated no-packet guest loopback-only checks; polling is not continuous egress proof"),
            "pairs":args.pairs,"settleSeconds":args.settle_seconds,"sampleSeconds":args.sample_seconds,
            "targetPollIntervalSeconds":args.interval,"browserFlags":list(BROWSER_FLAGS),"linuxLegacyExtraFlags":["--ozone-platform=x11"] if sys.platform=="linux" else [],
            "routes":["/browser/list","/kernels"],"runs":[],"cleanupErrors":[],
            "limitations":[
                "Empty synthetic data only; no browser profile launches, kernel fetch, proxy, external API, automation or user data.",
                "Pinned legacy Workbench and incomplete preview have different feature coverage and default routes.",
                "Initial-ready medians refer to different default pages and are not a comparable startup speed claim.",
                "Launch-to-profile-ready includes navigation and native accessibility/geometry/pixel observation costs; kernel metric includes preceding profile idle measurement.",
                "Working set is sum of observed RSS and can double count shared pages; not system-wide RAM freed.",
                "Kernel-page transition timing and idle samples only; no workload throughput, long-run leak guarantee or performance parity.",
                "Only descendants tied to observed process identities; detached/broker-owned processes or births/deaths between polls can be missed.",
                "Ownership and counter failures, identity churn or missing engine children invalidate paired comparisons.",
                "Process startup is fresh private data, not a flushed OS cache. Alternating order only mitigates warm-cache bias.",
                "Native run proves only the recorded platform/versions/viewport, not other operating systems or whole-project speed.",
                "Linux uses default native app sandboxes; any sandbox-denial is a failed gate, never retried with a weakened sandbox."
            ]}
    write_report(manifest,report)
    try:
        guard_offline(psutil)
        report["guestLoopbackPreflight"]="passed"
        artifacts=inspect_artifacts(args)
        report["artifacts"]=artifacts[-1]
        with display(args.viewport,report,args.allow_temporary_display_change):
            for pair in range(1,args.pairs+1):
                order=("legacy","wails") if pair%2 else ("wails","legacy")
                for variant in order:
                    row,cleaned=run_one(args,artifacts,variant,pair)
                    report["runs"].append(row)
                    write_report(manifest,report)
                    if not cleaned:
                        raise RuntimeError("workspace/child cleanup not confirmed; stopped before next run")
        guard_offline(psutil)
        report["guestLoopbackPostflight"]="passed"
        report["summary"]=summarize(report["runs"],args.pairs)
        if not report["cleanupErrors"] and all(x.get("comparison") is not None for x in report["summary"]["pages"].values()):
            report["status"]="measured"
    except Exception as e:
        report["error"]=safe_exception(e)
        report["summary"]=summarize(report["runs"],args.pairs)
    finally:
        write_report(manifest,report)
    print(json.dumps({"status":report["status"],"pairs":args.pairs,"manifest":str(manifest)},ensure_ascii=False))
    return 0 if report["status"]=="measured" else 1


if __name__=="__main__":
    raise SystemExit(main())
